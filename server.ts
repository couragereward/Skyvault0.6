import 'dotenv/config';
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getDataDir } from './server/dataPaths.ts';
import { checkNativeStorageWritable } from './server/nativeStorage.ts';
import {
  initializeGatewayCheckout,
  verifyGatewayTransaction,
  verifyPaystackWebhookSignature,
} from './server/payments.ts';
import { isEncryptionKeyEnvConfigured } from './server/pooled/credentialVault.ts';
import { pooledStore } from './server/pooled/pooledStore.ts';
import {
  getMaxFreeAccountsPerProvider,
  isSkyVaultS3Configured,
  isStarterS3Configured,
  isStarterStorageEnabled,
  POOLED_ALL_PROVIDER_PRESETS,
} from './server/pooled/types.ts';
import { listProviderDefinitions } from './server/providers/registry.ts';
import {
  deleteUserInSupabase,
  ensureUserSupabaseRecords,
  getSupabaseAnonKey,
  getSupabaseUrl,
  isSupabaseAdminConfigured,
  isSupabaseClientConfigured,
  updateUserDashboardDataInSupabase,
  updateUserProfileInSupabase,
  updateUserSettingsInSupabase,
  verifySupabaseAccessToken,
} from './server/supabaseService.ts';
import { checkSviRateLimit, runSviChat } from './server/sviEngine.ts';
import { workspaceStore } from './server/workspaceStore.ts';
import type {
  AppSectionId,
  PaymentGateway,
  PlanId,
  ProfileRecord,
  ThemePreference,
} from './src/types/skyvault.ts';

function resolveRequestOrigin(req: Request): string {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'http';
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

function isAllowedCorsOrigin(rawOrigin: string): boolean {
  const normalizedOrigin = rawOrigin.trim().replace(/\/+$/, '');
  if (!normalizedOrigin) return false;

  const frontendUrl = process.env.FRONTEND_URL?.trim()?.replace(/\/+$/, '');
  const appUrl = process.env.APP_URL?.trim()?.replace(/\/+$/, '');
  const backendUrl = process.env.BACKEND_URL?.trim()?.replace(/\/+$/, '');
  const renderUrl = process.env.RENDER_EXTERNAL_URL?.trim()?.replace(/\/+$/, '');
  const extraOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const isDev = process.env.NODE_ENV !== 'production';

  return (
    (Boolean(frontendUrl) && normalizedOrigin === frontendUrl) ||
    (Boolean(appUrl) && appUrl !== 'MY_APP_URL' && normalizedOrigin === appUrl) ||
    (Boolean(backendUrl) && normalizedOrigin === backendUrl) ||
    (Boolean(renderUrl) && normalizedOrigin === renderUrl) ||
    extraOrigins.includes(normalizedOrigin) ||
    (isDev && /^https?:\/\/localhost(?::\d+)?$/i.test(normalizedOrigin)) ||
    (isDev && /^https?:\/\/127\.0\.0\.1(?::\d+)?$/i.test(normalizedOrigin)) ||
    /^https:\/\/[a-z0-9.-]+\.run\.app$/i.test(normalizedOrigin) ||
    /^https:\/\/[a-z0-9.-]+\.onrender\.com$/i.test(normalizedOrigin) ||
    /^https:\/\/[a-z0-9.-]+\.vercel\.app$/i.test(normalizedOrigin) ||
    /^https:\/\/aistudio\.google\.com$/i.test(normalizedOrigin)
  );
}

function resolveFrontendOrigin(req: Request): string {
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (/^https?:\/\//i.test(originHeader) && isAllowedCorsOrigin(originHeader)) {
    return originHeader.replace(/\/+$/, '');
  }
  const frontendUrl = process.env.FRONTEND_URL?.trim();
  if (frontendUrl) {
    return frontendUrl.replace(/\/+$/, '');
  }
  const configured = process.env.APP_URL?.trim();
  if (configured && configured !== 'MY_APP_URL') {
    return configured.replace(/\/+$/, '');
  }
  const renderUrl = process.env.RENDER_EXTERNAL_URL?.trim();
  if (renderUrl) {
    return renderUrl.replace(/\/+$/, '');
  }
  return resolveRequestOrigin(req);
}

function resolveBackendOrigin(req: Request): string {
  const backendUrl = process.env.BACKEND_URL?.trim();
  if (backendUrl) {
    return backendUrl.replace(/\/+$/, '');
  }
  const renderUrl = process.env.RENDER_EXTERNAL_URL?.trim();
  if (renderUrl) {
    return renderUrl.replace(/\/+$/, '');
  }
  return resolveRequestOrigin(req);
}

function resolveAppOrigin(req: Request): string {
  return resolveFrontendOrigin(req);
}

function createSlidingWindowLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const valid = (buckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (valid.length >= maxRequests) {
      buckets.set(key, valid);
      return false;
    }
    valid.push(now);
    buckets.set(key, valid);
    if (buckets.size > 5000) {
      for (const [k, list] of buckets.entries()) {
        if (list.every((ts) => now - ts >= windowMs)) {
          buckets.delete(k);
        }
      }
    }
    return true;
  };
}

const authRateLimit = createSlidingWindowLimiter(25, 60_000);

const USER_SESSION_COOKIE = 'sv_session';
const ADMIN_SESSION_COOKIE = 'sv_admin_session';
const USER_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const ADMIN_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60;

function parseCookieValue(req: Request, cookieName: string): string | undefined {
  const rawCookie = req.headers.cookie;
  if (!rawCookie) return undefined;
  for (const part of rawCookie.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === cookieName) {
      const value = part.slice(eqIndex + 1).trim();
      try {
        return decodeURIComponent(value) || undefined;
      } catch {
        return value || undefined;
      }
    }
  }
  return undefined;
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || forwardedProto === 'https';
}

function appendSetCookie(res: Response, cookieLine: string): void {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', cookieLine);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev.map(String), cookieLine]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieLine]);
  }
}

function setSessionCookie(req: Request, res: Response, name: string, value: string, maxAgeSeconds: number): void {
  const encoded = encodeURIComponent(value);
  const https = isHttpsRequest(req);
  const attrs = https
    ? `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None; Partitioned`
    : `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax`;
  appendSetCookie(res, `${name}=${encoded}; ${attrs}`);
}

function clearSessionCookie(req: Request, res: Response, name: string): void {
  const https = isHttpsRequest(req);
  const attrs = https
    ? 'Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned'
    : 'Path=/; Max-Age=0; HttpOnly; SameSite=Lax';
  appendSetCookie(res, `${name}=; ${attrs}`);
}

function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return undefined;
  const token = authHeader.slice(7).trim();
  return token || undefined;
}

function extractUserToken(req: Request): string | undefined {
  return extractBearerToken(req) || parseCookieValue(req, USER_SESSION_COOKIE);
}

function extractAdminToken(req: Request): string | undefined {
  return extractBearerToken(req) || parseCookieValue(req, ADMIN_SESSION_COOKIE);
}

async function resolveVerifiedSupabaseProfile(token: string): Promise<ProfileRecord | null> {
  const verifiedUser = await verifySupabaseAccessToken(token);
  if (!verifiedUser) return null;

  const dbRecords = await ensureUserSupabaseRecords(verifiedUser);
  if (dbRecords) {
    return workspaceStore.hydrateSupabaseRecords({
      profile: dbRecords.profile,
      user_settings: dbRecords.user_settings,
      user_dashboard_data: dbRecords.user_dashboard_data,
    });
  }

  const synced = workspaceStore.syncSupabaseUser({
    user_id: verifiedUser.id,
    email: verifiedUser.email,
    full_name: verifiedUser.full_name,
  });
  return synced.profile;
}

async function requireUserSession(req: Request, res: Response): Promise<ProfileRecord | null> {
  try {
    const token = extractUserToken(req);
    if (!token) {
      res.status(401).json({ error: 'Authentication required. Sign in with your Sky Vault account.' });
      return null;
    }
    const existing = workspaceStore.verifySession(token);
    if (existing) return existing;

    const supaProfile = await resolveVerifiedSupabaseProfile(token);
    if (supaProfile) return supaProfile;

    res.status(401).json({ error: 'Invalid or expired authentication session.' });
    return null;
  } catch (err) {
    const status = (err as Error & { statusCode?: number }).statusCode ?? 401;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Authentication required.' });
    return null;
  }
}

async function requireWorkspaceSession(req: Request, res: Response): Promise<ProfileRecord | null> {
  const userToken = extractUserToken(req);
  if (userToken) {
    const verified = workspaceStore.verifySession(userToken);
    if (verified) return verified;
    const supaProfile = await resolveVerifiedSupabaseProfile(userToken);
    if (supaProfile) return supaProfile;
  }
  const adminToken = extractAdminToken(req);
  if (adminToken && workspaceStore.verifyAdminSession(adminToken)) {
    return workspaceStore.getWorkspace('admin-console', resolveAppOrigin(req)).profile;
  }
  res.status(401).json({ error: 'Authentication required to access workspace data.' });
  return null;
}

/* Initial-launch storage endpoints return 503 STORAGE_UNAVAILABLE via sendStorageUnavailable. */

function isDurableDataDirConfigured(): boolean {
  return Boolean(process.env.SKYVAULT_DATA_DIR?.trim() || process.env.RENDER_DISK_PATH?.trim());
}

function sendStorageUnavailable(res: Response, featureLabel = 'Storage integrations and backups'): void {
  res.status(503).json({
    code: 'STORAGE_UNAVAILABLE',
    error: `Coming soon — ${featureLabel} are temporarily unavailable for this initial launch.`,
  });
}

function logStartupEnvironmentStatus(): void {
  const starterFlag = isStarterStorageEnabled();
  const starterCreds = isStarterS3Configured();
  const dataDir = getDataDir();
  const durableDir = isDurableDataDirConfigured();
  const checks = [
    `SupabaseAuth=${isSupabaseClientConfigured() ? 'READY' : 'UNSET'}`,
    `SupabaseDB=${isSupabaseAdminConfigured() ? 'READY' : 'UNSET'}`,
    `EncryptionVault=${isEncryptionKeyEnvConfigured() ? 'ENV' : 'RUNTIME_FILE'}`,
    `DataDir=${dataDir}`,
    `DurableMount=${durableDir ? 'CONFIGURED' : 'LOCAL_FS'}`,
    `GeminiSVI=${process.env.GEMINI_API_KEY?.trim() ? 'READY' : 'UNSET'}`,
    `Paystack=${process.env.PAYSTACK_SECRET_KEY?.trim() ? 'READY' : 'UNSET'}`,
    `Flutterwave=DISABLED`,
    `StorageIntegrations=DISABLED`,
    `MaxAccountsPerProvider=${getMaxFreeAccountsPerProvider()}`,
  ];
  console.log(`[SkyVault Startup] ${checks.join(' | ')}`);
  if (starterFlag && !starterCreds) {
    console.warn(
      '[SkyVault WARNING] STARTER_STORAGE_ENABLED=true but STARTER_S3_ENDPOINT/BUCKET/ACCESS_KEY/SECRET_KEY are missing. Starter bucket will remain inactive until configured.',
    );
  }
}

export async function createApp(options?: { attachVite?: boolean }): Promise<express.Express> {
  const attachVite = options?.attachVite ?? (process.env.NODE_ENV !== 'production' && !process.env.VITEST);
  if (!process.env.VITEST) {
    logStartupEnvironmentStatus();
  }
  const app = express();

  app.set('trust proxy', true);

  // Request-ID & single-line structured HTTP observability (never logs auth headers or credentials)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = crypto.randomUUID();
    const startMs = Date.now();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    res.on('finish', () => {
      if (req.originalUrl.startsWith('/api/')) {
        const cleanPath = req.originalUrl.split('?')[0];
        console.log(
          `[HTTP] ${JSON.stringify({
            requestId,
            method: req.method,
            path: cleanPath,
            status: res.statusCode,
            ms: Date.now() - startMs,
          })}`,
        );
      }
    });

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com",
    );

    // Strict origin CORS (never wildcard '*' on authenticated APIs)
    const origin = req.headers.origin;
    if (origin) {
      const allowed = isAllowedCorsOrigin(origin);
      if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Content-SHA256, X-Request-Id');
      }
      if (req.method === 'OPTIONS') {
        res.status(allowed ? 204 : 403).end();
        return;
      }
    }

    // CSRF guard for cookie-authenticated API mutations without a Bearer token
    if (
      req.originalUrl.startsWith('/api/') &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
      !extractBearerToken(req) &&
      (parseCookieValue(req, USER_SESSION_COOKIE) || parseCookieValue(req, ADMIN_SESSION_COOKIE))
    ) {
      const cleanPath = req.originalUrl.split('?')[0];
      const csrfExempt =
        cleanPath === '/api/auth/login' ||
        cleanPath === '/api/auth/register' ||
        cleanPath === '/api/auth/logout' ||
        cleanPath === '/api/auth/forgot-password' ||
        cleanPath === '/api/auth/reset-password' ||
        cleanPath === '/api/admin/login' ||
        cleanPath === '/api/admin/setup-password' ||
        cleanPath === '/api/admin/logout' ||
        cleanPath === '/api/admin/forgot-password' ||
        cleanPath === '/api/admin/reset-password' ||
        cleanPath.startsWith('/api/webhooks/');
      if (!csrfExempt) {
        const hasRequestedWith = String(req.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest';
        const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
        const requestHost = forwardedHost || req.headers.host || '';
        let sameOrigin = false;
        if (origin && requestHost) {
          try {
            sameOrigin = new URL(origin).host === requestHost;
          } catch {
            sameOrigin = false;
          }
        }
        if (!hasRequestedWith && !sameOrigin) {
          res.status(403).json({ error: 'Cross-site request rejected. Refresh the page and try again.' });
          return;
        }
      }
    }
    next();
  });

  app.use(
    express.json({
      limit: '25mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );

  app.get(['/health', '/api/health'], (_req: Request, res: Response) => {
    const storageCheck = checkNativeStorageWritable();
    res.status(200).json({
      status: 'ok',
      service: 'sky-vault',
      auth_mode: isSupabaseClientConfigured() ? 'supabase' : 'unconfigured',
      supabase_configured: isSupabaseClientConfigured(),
      supabase_db_configured: isSupabaseAdminConfigured(),
      storage_integrations_enabled: false,
      storage_writable: storageCheck.ok,
      durable_storage_configured: isDurableDataDirConfigured(),
    });
  });

  app.get('/api/auth/bootstrap', (_req: Request, res: Response) => {
    const supabaseUrl = getSupabaseUrl();
    const supabaseAnonKey = getSupabaseAnonKey();
    const supabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey) || isSupabaseClientConfigured();
    res.json({
      mode: supabaseConfigured ? 'supabase' : 'demo',
      supabase_configured: supabaseConfigured,
      supabase_db_configured: isSupabaseAdminConfigured(),
      ...(supabaseUrl && supabaseAnonKey
        ? { supabase_url: supabaseUrl, supabase_anon_key: supabaseAnonKey }
        : {}),
    });
  });

  /* ==========================================================================
     AUTH & SESSION ENDPOINTS (SUPABASE SINGLE AUTH SYSTEM)
     ========================================================================== */
  app.post('/api/auth/register', (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'SUPABASE_AUTH_REQUIRED',
      error: 'Account registration uses Supabase Authentication directly.',
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    if (!authRateLimit(`login:${req.ip || 'anon'}`)) {
      res.status(429).json({ error: 'Too many sign-in attempts. Please wait a minute.' });
      return;
    }
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const adminEmail =
        process.env.ADMIN_RECOVERY_EMAIL?.trim().toLowerCase() ||
        process.env.ADMIN_EMAILS?.split(',')[0]?.trim().toLowerCase() ||
        'couragereward@gmail.com';
      if (email && email === adminEmail && password) {
        const result = workspaceStore.loginAccount({ email, password });
        if (result.is_admin) {
          clearSessionCookie(req, res, USER_SESSION_COOKIE);
          setSessionCookie(
            req,
            res,
            ADMIN_SESSION_COOKIE,
            result.admin_session_token,
            ADMIN_COOKIE_MAX_AGE_SECONDS,
          );
          res.json(result);
          return;
        }
      }
      res.status(410).json({
        code: 'SUPABASE_AUTH_REQUIRED',
        error: 'Standard user sign-in uses Supabase Authentication.',
      });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 401;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Invalid credentials',
      });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const token = extractUserToken(req);
    if (token) {
      workspaceStore.logoutSession(token);
    }
    clearSessionCookie(req, res, USER_SESSION_COOKIE);
    res.json({ signed_out: true });
  });

  app.post('/api/auth/forgot-password', (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'SUPABASE_AUTH_REQUIRED',
      error: 'Password reset uses Supabase Authentication.',
    });
  });

  app.post('/api/auth/reset-password', (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'SUPABASE_AUTH_REQUIRED',
      error: 'Password reset uses Supabase Authentication.',
    });
  });

  app.get('/api/auth/me', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    res.json({ profile });
  });

  app.delete('/api/auth/account', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    try {
      await deleteUserInSupabase(profile.user_id);
      const result = workspaceStore.deleteUserAccount(profile.user_id);
      clearSessionCookie(req, res, USER_SESSION_COOKIE);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to delete account' });
    }
  });

  app.post('/api/auth/supabase-session', async (req: Request, res: Response) => {
    if (!authRateLimit(`supa:${req.ip || 'anon'}`)) {
      res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute.' });
      return;
    }
    try {
      if (!isSupabaseClientConfigured()) {
        res.status(428).json({ error: 'Supabase authentication is not configured on the server.' });
        return;
      }

      const supabaseToken =
        extractBearerToken(req) ||
        (typeof req.body?.access_token === 'string' ? req.body.access_token.trim() : '');
      if (!supabaseToken) {
        res.status(401).json({ error: 'Supabase access token is required.' });
        return;
      }

      const verifiedUser = await verifySupabaseAccessToken(supabaseToken);
      if (!verifiedUser) {
        res.status(401).json({ error: 'Invalid or expired Supabase session token.' });
        return;
      }

      const dbRecords = await ensureUserSupabaseRecords(verifiedUser);
      if (dbRecords) {
        workspaceStore.hydrateSupabaseRecords({
          profile: dbRecords.profile,
          user_settings: dbRecords.user_settings,
          user_dashboard_data: dbRecords.user_dashboard_data,
        });
      }

      const result = workspaceStore.syncSupabaseUser({
        user_id: verifiedUser.id,
        email: verifiedUser.email,
        full_name: dbRecords?.profile.full_name ?? verifiedUser.full_name,
        plan_id: dbRecords?.profile.plan_id,
        theme_preference: dbRecords?.profile.theme_preference,
      });
      setSessionCookie(req, res, USER_SESSION_COOKIE, result.session_token, USER_COOKIE_MAX_AGE_SECONDS);
      res.json({
        ...result,
        user_settings:
          dbRecords?.user_settings ?? workspaceStore.getUserSettings(verifiedUser.id),
        user_dashboard_data:
          dbRecords?.user_dashboard_data ?? workspaceStore.getUserDashboardData(verifiedUser.id),
      });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to exchange Supabase session',
      });
    }
  });

  app.post('/api/auth/firebase-session', (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'FIREBASE_AUTH_REMOVED',
      error: 'Firebase authentication has been retired. Sign in with Supabase Authentication.',
    });
  });

  app.get('/api/workspace', async (req: Request, res: Response) => {
    const profile = await requireWorkspaceSession(req, res);
    if (!profile) return;
    if (profile.user_id !== 'admin-console') {
      const bearer = extractBearerToken(req);
      if (bearer && bearer.split('.').length === 3) {
        await resolveVerifiedSupabaseProfile(bearer);
      }
    }
    res.json(workspaceStore.getWorkspace(profile.user_id, resolveBackendOrigin(req)));
  });

  app.post('/api/workspace/dismiss-legacy-notice', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    res.json({ dismissed: true });
  });

  app.patch('/api/profile/theme', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    const theme = req.body?.theme_preference as ThemePreference | undefined;
    if (!theme || !['light', 'dark', 'system'].includes(theme)) {
      res.status(400).json({ error: 'theme_preference must be light, dark, or system' });
      return;
    }
    try {
      const dbProfile = await updateUserProfileInSupabase(profile.user_id, {
        theme_preference: theme,
      });
      const updated = workspaceStore.updateTheme(theme, profile.user_id);
      workspaceStore.updateUserSettings(profile.user_id, { theme_preference: theme });
      res.json({ profile: dbProfile ?? updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update theme' });
    }
  });

  app.patch('/api/profile', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    try {
      const fullName = typeof req.body?.full_name === 'string' ? req.body.full_name : '';
      const dbProfile = await updateUserProfileInSupabase(profile.user_id, { full_name: fullName });
      const updated = workspaceStore.updateUserProfile(profile.user_id, { full_name: fullName });
      res.json({ profile: dbProfile ?? updated });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to update profile',
      });
    }
  });

  app.get('/api/settings', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    res.json({ user_settings: workspaceStore.getUserSettings(profile.user_id) });
  });

  app.patch('/api/settings', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    try {
      const schema = z.object({
        theme_preference: z.enum(['light', 'dark', 'system']).optional(),
        default_section: z
          .enum([
            'dashboard',
            'discover',
            'accounts',
            'native_vault',
            'drawers',
            'backups',
            'device_backup',
            'recovery',
            'plans',
            'svi',
            'settings',
          ])
          .optional(),
        email_notifications: z.boolean().optional(),
        security_alerts: z.boolean().optional(),
        compact_mode: z.boolean().optional(),
        preferences: z.record(z.string(), z.unknown()).optional(),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings payload.' });
        return;
      }
      const patch = parsed.data as {
        theme_preference?: ThemePreference;
        default_section?: AppSectionId;
        email_notifications?: boolean;
        security_alerts?: boolean;
        compact_mode?: boolean;
        preferences?: Record<string, unknown>;
      };
      const dbSettings = await updateUserSettingsInSupabase(profile.user_id, patch);
      const localSettings = workspaceStore.updateUserSettings(profile.user_id, patch);
      res.json({ user_settings: dbSettings ?? localSettings });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to save settings' });
    }
  });

  app.get('/api/dashboard', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    res.json({ user_dashboard_data: workspaceStore.getUserDashboardData(profile.user_id) });
  });

  app.patch('/api/dashboard', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    try {
      const savedItemSchema = z.object({
        id: z.string().trim().min(1).max(64),
        title: z.string().trim().min(1).max(140),
        category: z.enum(['note', 'checklist', 'bookmark']).default('checklist'),
        completed: z.boolean().default(false),
        created_at: z.string().optional(),
      });
      const schema = z.object({
        workspace_title: z.string().trim().min(1).max(80).optional(),
        dashboard_note: z.string().max(4000).optional(),
        pinned_sections: z
          .array(
            z.enum([
              'dashboard',
              'discover',
              'accounts',
              'native_vault',
              'drawers',
              'backups',
              'device_backup',
              'recovery',
              'plans',
              'svi',
              'settings',
            ]),
          )
          .max(11)
          .optional(),
        saved_items: z.array(savedItemSchema).max(50).optional(),
        dashboard_state: z.record(z.string(), z.unknown()).optional(),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid dashboard payload.' });
        return;
      }
      const patch = {
        ...parsed.data,
        saved_items: parsed.data.saved_items?.map((item) => ({
          id: item.id,
          title: item.title,
          category: item.category,
          completed: item.completed,
          created_at: item.created_at || new Date().toISOString(),
        })),
      };
      const dbDashboard = await updateUserDashboardDataInSupabase(profile.user_id, patch);
      const localDashboard = workspaceStore.updateUserDashboardData(profile.user_id, patch);
      res.json({ user_dashboard_data: dbDashboard ?? localDashboard });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to save dashboard data' });
    }
  });

  app.post('/api/auth/change-password', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    res.status(410).json({
      code: 'SUPABASE_AUTH_REQUIRED',
      error: 'Password updates are handled through Supabase Authentication.',
    });
  });

  /* ==========================================================================
     PROVIDER DISCOVERY & CREDENTIAL-BASED POOLED STORAGE ROUTES
     ========================================================================== */
  app.get('/api/providers', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
    const providers = listProviderDefinitions()
      .filter((p) => !category || category === 'all' || p.category === category)
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q),
      );
    res.json({ providers });
  });

  app.get('/api/pooled/presets', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    res.json({
      presets: POOLED_ALL_PROVIDER_PRESETS,
      skyvaultS3Configured: isSkyVaultS3Configured(),
      maxFreeAccountsPerProvider: getMaxFreeAccountsPerProvider(),
    });
  });

  app.get('/api/pooled/state', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    const starterQuota = workspaceStore.getStarterConfig().starter_quota_bytes;
    res.json({
      summary: pooledStore.getSummaryForUser(profile.user_id, starterQuota),
      accounts: pooledStore.listPublicAccountsForUser(profile.user_id),
      files: pooledStore.listFilesForUser(profile.user_id),
    });
  });

  app.post('/api/pooled/test', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connection testing');
  });

  app.post('/api/pooled/accounts', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connections');
  });

  app.patch('/api/pooled/accounts/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage account management');
  });

  app.post('/api/pooled/accounts/:id/test', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connection testing');
  });

  app.post('/api/pooled/accounts/:id/sync', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage sync');
  });

  app.post('/api/pooled/accounts/:id/migrate', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'storage migration');
  });

  app.delete('/api/pooled/accounts/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connections');
  });

  app.post('/api/pooled/sync-all', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage sync');
  });

  app.patch('/api/pooled/settings', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'pooled drive replication settings');
  });

  app.post('/api/pooled/uploads/init', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'cloud file uploads');
  });

  app.put(
    '/api/pooled/uploads/:uploadId/part/:partIndex',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    async (req: Request, res: Response) => {
      const profile = await requireUserSession(req, res);
      if (!profile) return;
      sendStorageUnavailable(res, 'cloud file uploads');
    },
  );

  app.post('/api/pooled/uploads/:uploadId/complete', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'cloud file uploads');
  });

  app.delete('/api/pooled/uploads/:uploadId', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'cloud file uploads');
  });

  app.post('/api/pooled/upload', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'cloud file uploads');
  });

  app.get('/api/pooled/files/:id/download', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'cloud file downloads');
  });

  app.delete('/api/pooled/files/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'cloud file deletions');
  });

  /* ==========================================================================
     DIRECT CREDENTIAL CLOUD ACCOUNT ROUTES (TEMPORARILY DISABLED FOR LAUNCH)
     ========================================================================== */
  app.post('/api/cloud-accounts/connect-key', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connections');
  });

  app.post('/api/cloud-accounts/:id/sync', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage sync');
  });

  app.post('/api/cloud-accounts/:id/disconnect', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connections');
  });

  app.post('/api/cloud-accounts/:provider/:action', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'external storage connections');
  });

  /* ==========================================================================
     MY SKY VAULT NATIVE STORAGE & COMPLETE DEVICE BACKUP (DISABLED FOR LAUNCH)
     ========================================================================== */
  app.post('/api/native-storage/folders', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'Sky Vault storage folders');
  });

  app.post('/api/native-storage/upload', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'Sky Vault file uploads');
  });

  app.get('/api/native-storage/files/:id/download', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'Sky Vault file downloads');
  });

  app.delete('/api/native-storage/files/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'Sky Vault file deletions');
  });

  app.post('/api/device-backup/uploads/init', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'complete device backups');
  });

  app.put(
    '/api/device-backup/uploads/:uploadId/part/:partIndex',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    async (req: Request, res: Response) => {
      const profile = await requireUserSession(req, res);
      if (!profile) return;
      sendStorageUnavailable(res, 'complete device backups');
    },
  );

  app.post('/api/device-backup/uploads/:uploadId/complete', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'complete device backups');
  });

  app.delete('/api/device-backup/uploads/:uploadId', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'complete device backups');
  });

  app.post('/api/device-backup/runs', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'device backup runs');
  });

  /* ==========================================================================
     SUBSCRIPTION BILLING, GATEWAY VERIFICATION & LIFECYCLE
     ========================================================================== */
  app.post('/api/subscriptions/checkout', async (req: Request, res: Response) => {
    const activeUser = await requireUserSession(req, res);
    if (!activeUser) return;
    try {
      const planId = String(req.body?.plan_id ?? '') as PlanId;
      const gateway = String(req.body?.gateway ?? 'paystack') as PaymentGateway;
      const billingCycle = (req.body?.billing_cycle === 'annual' ? 'annual' : 'monthly') as 'monthly' | 'annual';

      if (planId === 'free' || gateway === 'free') {
        const result = workspaceStore.downgradeToFree(undefined, activeUser.user_id);
        res.json({ status: 'downgraded', ...result });
        return;
      }

      if (gateway === 'flutterwave') {
        res.status(503).json({
          code: 'FLUTTERWAVE_DISABLED',
          error: 'Flutterwave payment processing is temporarily disabled for initial launch.',
        });
        return;
      }

      if (gateway !== 'paystack') {
        res.status(400).json({ error: 'Unsupported payment gateway.' });
        return;
      }

      if (!process.env.PAYSTACK_SECRET_KEY?.trim()) {
        res.status(428).json({
          code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
          error:
            'Payment activation is pending. Paystack secret key (PAYSTACK_SECRET_KEY) is not configured yet, so paid plans cannot be activated.',
          required_env_var: 'PAYSTACK_SECRET_KEY',
        });
        return;
      }

      const pending = workspaceStore.createPendingCheckout({
        user_id: activeUser.user_id,
        email: activeUser.email,
        plan_id: planId,
        gateway,
        billing_cycle: billingCycle,
      });

      const frontendOrigin = resolveFrontendOrigin(req);
      const backendOrigin = resolveBackendOrigin(req);
      const session = await initializeGatewayCheckout({
        gateway,
        email: activeUser.email,
        amount_ngn: pending.amount_ngn,
        reference: pending.reference,
        callback_url: `${frontendOrigin}/?payment_verify=${encodeURIComponent(pending.reference)}&gateway=${gateway}`,
        metadata: {
          user_id: activeUser.user_id,
          plan_id: planId,
          billing_cycle: billingCycle,
        },
      });

      res.json({
        status: 'checkout_initialized',
        authorization_url: session.authorization_url,
        reference: session.reference,
        access_code: session.access_code,
        webhook_url: `${backendOrigin}/api/webhooks/${gateway}`,
      });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Checkout initialization failed' });
    }
  });

  app.post('/api/subscriptions/verify', async (req: Request, res: Response) => {
    const activeUser = await requireUserSession(req, res);
    if (!activeUser) return;
    try {
      const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim() : '';
      const transactionId = typeof req.body?.transaction_id === 'string' ? req.body.transaction_id.trim() : undefined;
      if (!reference) {
        res.status(400).json({ error: 'Payment reference is required for backend verification.' });
        return;
      }

      const alreadyVerified = workspaceStore.getSubscriptionByReference(reference, activeUser.user_id);
      if (alreadyVerified) {
        const ws = workspaceStore.getWorkspace(activeUser.user_id);
        res.json({
          verified: true,
          already_processed: true,
          profile: ws.profile,
          subscription: alreadyVerified,
          entitlements: ws.entitlements,
        });
        return;
      }

      const pending = workspaceStore.getPendingCheckout(reference);
      if (pending) {
        if (pending.user_id !== activeUser.user_id) {
          res.status(403).json({ error: 'This payment reference belongs to a different Sky Vault account.' });
          return;
        }
        if (pending.status === 'failed' || pending.status === 'abandoned') {
          res.status(402).json({
            error: pending.failure_reason || `Payment status is "${pending.status}". Paid plan was not activated.`,
          });
          return;
        }

        const requiredEnv = pending.gateway === 'paystack' ? 'PAYSTACK_SECRET_KEY' : 'FLUTTERWAVE_SECRET_KEY';
        if (!process.env[requiredEnv]?.trim()) {
          res.status(428).json({
            code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
            error: `${requiredEnv} must be configured on the server before payment verification can run.`,
          });
          return;
        }

        const check = await verifyGatewayTransaction({
          gateway: pending.gateway,
          reference: pending.reference,
          transaction_id: transactionId,
          expected_amount_ngn: pending.amount_ngn,
          expected_user_id: pending.user_id,
          expected_email: pending.email,
        });

        if (!check.verified) {
          const failureStatus = check.gateway_status === 'abandoned' ? 'abandoned' : 'failed';
          workspaceStore.markCheckoutFailed(
            pending.reference,
            check.failure_reason || `Gateway status "${check.gateway_status}"`,
            failureStatus,
          );
          res.status(402).json({
            error:
              check.failure_reason ||
              `Gateway reported status "${check.gateway_status}" (verified NGN ${check.paid_amount_ngn}). Paid plan was not activated.`,
          });
          return;
        }

        const activated = workspaceStore.activateVerifiedSubscription({
          plan_id: pending.plan_id,
          gateway: pending.gateway,
          billing_cycle: pending.billing_cycle,
          gateway_reference: pending.reference,
          amount_ngn: check.paid_amount_ngn,
          verification_note: `Backend verified via ${pending.gateway} (${check.currency} ${check.paid_amount_ngn})`,
          intended_user_id: pending.user_id,
          actor: 'user',
        });

        res.json({ verified: true, ...activated });
        return;
      }

      if (!process.env.PAYSTACK_SECRET_KEY?.trim()) {
        res.status(404).json({ error: 'No pending checkout found for that reference.' });
        return;
      }

      const fallbackCheck = await verifyGatewayTransaction({
        gateway: 'paystack',
        reference,
        expected_amount_ngn: 1,
        expected_user_id: activeUser.user_id,
        expected_email: activeUser.email,
      });

      if (!fallbackCheck.verified) {
        res.status(fallbackCheck.gateway_status === 'not_found' ? 404 : 402).json({
          error: fallbackCheck.failure_reason || 'Invalid or unverified transaction reference.',
        });
        return;
      }

      const metaPlanId =
        fallbackCheck.metadata && typeof fallbackCheck.metadata.plan_id === 'string'
          ? (fallbackCheck.metadata.plan_id as PlanId)
          : undefined;
      const metaCycle =
        fallbackCheck.metadata?.billing_cycle === 'annual' ? ('annual' as const) : ('monthly' as const);
      const plan = workspaceStore.getPlans().find((p) => p.id === metaPlanId);
      if (!plan) {
        res.status(400).json({ error: 'Verified transaction metadata is missing a valid Sky Vault plan.' });
        return;
      }
      const expectedNgn = metaCycle === 'annual' ? plan.price_ngn_annual : plan.price_ngn_monthly;
      if (expectedNgn <= 0 || fallbackCheck.paid_amount_kobo < Math.round(expectedNgn * 100)) {
        res.status(402).json({
          error: `Paid amount (${fallbackCheck.paid_amount_ngn} NGN) is below the required plan price (${expectedNgn} NGN).`,
        });
        return;
      }

      const activated = workspaceStore.activateVerifiedSubscription({
        plan_id: plan.id,
        gateway: 'paystack',
        billing_cycle: metaCycle,
        gateway_reference: reference,
        amount_ngn: fallbackCheck.paid_amount_ngn,
        verification_note: `Backend verified via Paystack (${fallbackCheck.currency} ${fallbackCheck.paid_amount_ngn})`,
        intended_user_id: activeUser.user_id,
        actor: 'user',
      });

      res.json({ verified: true, ...activated });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Payment verification failed' });
    }
  });

  app.post('/api/subscriptions/downgrade', async (req: Request, res: Response) => {
    const activeUser = await requireUserSession(req, res);
    if (!activeUser) return;
    const out = workspaceStore.downgradeToFree(undefined, activeUser.user_id);
    res.json(out);
  });

  app.post('/api/subscriptions/lifecycle', async (req: Request, res: Response) => {
    const adminToken = extractAdminToken(req);
    const isAdmin = workspaceStore.verifyAdminSession(adminToken);
    let userId: string | undefined;
    if (!isAdmin) {
      const user = await requireUserSession(req, res);
      if (!user) return;
      userId = user.user_id;
    }
    try {
      const action = req.body?.action as
        | 'enter_grace_period'
        | 'expire_subscription'
        | 'cancel_subscription'
        | 'refund_latest'
        | 'restore_active';
      const allowed = [
        'enter_grace_period',
        'expire_subscription',
        'cancel_subscription',
        'refund_latest',
        'restore_active',
      ];
      if (!allowed.includes(action)) {
        res.status(400).json({ error: 'Invalid lifecycle action.' });
        return;
      }
      const entitlements = workspaceStore.applySubscriptionLifecycle(action, { isAdmin, userId });
      res.json({ entitlements });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Lifecycle update failed' });
    }
  });

  app.post('/api/webhooks/paystack', async (req: Request, res: Response) => {
    try {
      if (!process.env.PAYSTACK_SECRET_KEY?.trim()) {
        res.status(503).json({ error: 'Paystack webhook secret is not configured on the server.' });
        return;
      }

      const rawBody = (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
      const signature = String(req.headers['x-paystack-signature'] ?? '');
      if (!verifyPaystackWebhookSignature(rawBody, signature)) {
        console.warn('[Paystack Webhook] Rejected request with invalid HMAC-SHA512 signature');
        res.status(401).json({ error: 'Invalid Paystack webhook signature' });
        return;
      }

      const event = String(req.body?.event ?? '');
      const data = (req.body?.data ?? {}) as Record<string, unknown>;
      const reference = String(data.reference ?? data.transaction_reference ?? '');
      const eventKey = `paystack:${event}:${String(data.id ?? reference ?? 'none')}`;

      if (!workspaceStore.claimWebhookEventKey(eventKey)) {
        res.json({ received: true, duplicate: true });
        return;
      }

      if (event === 'charge.success' && reference) {
        const currency = String(data.currency ?? '').toUpperCase();
        const paidKobo = Math.round(Number(data.amount ?? 0));
        const paidNgn = Math.round(paidKobo / 100);
        const metadata = (data.metadata ?? {}) as Record<string, unknown>;
        const pending = workspaceStore.getPendingCheckout(reference);

        const planId = pending?.plan_id ?? (typeof metadata.plan_id === 'string' ? (metadata.plan_id as PlanId) : undefined);
        const billingCycle = pending?.billing_cycle ?? (metadata.billing_cycle === 'annual' ? 'annual' : 'monthly');
        const intendedUserId = pending?.user_id ?? (typeof metadata.user_id === 'string' ? metadata.user_id : undefined);
        const plan = workspaceStore.getPlans().find((p) => p.id === planId);

        if (!plan) {
          console.warn(`[Paystack Webhook] Ignored charge.success for unknown plan (ref=${reference})`);
          res.status(400).json({ error: 'Transaction plan could not be resolved.' });
          return;
        }

        const expectedNgn =
          pending?.amount_ngn ?? (billingCycle === 'annual' ? plan.price_ngn_annual : plan.price_ngn_monthly);
        if (currency !== 'NGN' || expectedNgn <= 0 || paidKobo < Math.round(expectedNgn * 100)) {
          const reason = `Webhook amount/currency mismatch for ref=${reference}: got ${paidNgn} ${currency}, expected ${expectedNgn} NGN`;
          console.warn(`[Paystack Webhook] ${reason}`);
          workspaceStore.markCheckoutFailed(reference, reason, 'failed');
          res.status(400).json({ error: 'Amount or currency mismatch' });
          return;
        }

        const outcome = workspaceStore.activateVerifiedSubscription({
          plan_id: plan.id,
          gateway: 'paystack',
          billing_cycle: billingCycle,
          gateway_reference: reference,
          amount_ngn: paidNgn,
          verification_note: `Verified via Paystack HMAC webhook (${currency} ${paidNgn})`,
          intended_user_id: intendedUserId,
          actor: 'system',
        });

        res.json({ received: true, duplicate: outcome.already_processed, plan_id: plan.id });
        return;
      }

      if (event === 'charge.failed') {
        const reason = String(data.gateway_response ?? 'Paystack charge failed');
        if (reference) {
          workspaceStore.markCheckoutFailed(reference, reason, 'failed');
        }
        res.json({ received: true, handled: 'charge.failed' });
        return;
      }

      if (event === 'invoice.payment_failed') {
        workspaceStore.applySubscriptionLifecycle('enter_grace_period');
        res.json({ received: true, handled: 'invoice.payment_failed' });
        return;
      }

      if (event === 'refund.processed') {
        workspaceStore.applySubscriptionLifecycle('refund_latest');
        res.json({ received: true, handled: 'refund.processed' });
        return;
      }

      res.json({ received: true, event });
    } catch (err) {
      console.error('[Paystack Webhook] Processing error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Internal webhook processing error' });
    }
  });

  app.post('/api/webhooks/flutterwave', (_req: Request, res: Response) => {
    res.status(503).json({
      code: 'FLUTTERWAVE_DISABLED',
      error: 'Flutterwave payment processing is temporarily disabled for initial launch.',
    });
  });

  /* ==========================================================================
     ADMIN AUTHENTICATION & CONFIGURATION DASHBOARD
     ========================================================================== */
  app.get('/api/admin/auth/status', (_req: Request, res: Response) => {
    res.json(workspaceStore.getAdminAuthStatus());
  });

  app.post('/api/admin/setup-password', (req: Request, res: Response) => {
    if (!authRateLimit(`admsetup:${req.ip || 'anon'}`)) {
      res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
      return;
    }
    if (
      process.env.NODE_ENV === 'production' &&
      !process.env.ADMIN_ACCESS_PASSWORD?.trim() &&
      process.env.ALLOW_ADMIN_BOOTSTRAP !== 'true'
    ) {
      res.status(403).json({
        error:
          'First-run admin password claiming is disabled in production. Configure ADMIN_ACCESS_PASSWORD in your backend environment variables.',
      });
      return;
    }
    try {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const result = workspaceStore.setupAdminPassword(password);
      setSessionCookie(req, res, ADMIN_SESSION_COOKIE, result.admin_session_token, ADMIN_COOKIE_MAX_AGE_SECONDS);
      res.status(201).json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to configure admin password',
      });
    }
  });

  app.post('/api/admin/login', (req: Request, res: Response) => {
    if (!authRateLimit(`admlogin:${req.ip || 'anon'}`)) {
      res.status(429).json({ error: 'Too many admin login attempts. Please wait a minute.' });
      return;
    }
    try {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const result = workspaceStore.loginAdmin(password);
      setSessionCookie(req, res, ADMIN_SESSION_COOKIE, result.admin_session_token, ADMIN_COOKIE_MAX_AGE_SECONDS);
      res.json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 401;
      const code = (err as Error & { code?: string }).code;
      res.status(status).json({
        code,
        error: err instanceof Error ? err.message : 'Invalid administrator password',
      });
    }
  });

  app.post('/api/admin/logout', (req: Request, res: Response) => {
    const token = extractAdminToken(req);
    if (token) {
      workspaceStore.logoutAdminSession(token);
    }
    clearSessionCookie(req, res, ADMIN_SESSION_COOKIE);
    res.json({ signed_out: true });
  });

  app.post('/api/admin/forgot-password', async (req: Request, res: Response) => {
    if (!authRateLimit(`admfp:${req.ip || 'anon'}`)) {
      res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
      return;
    }
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      const result = await workspaceStore.requestAdminPasswordReset(email);
      res.json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to process administrator recovery request',
      });
    }
  });

  app.post('/api/admin/reset-password', (req: Request, res: Response) => {
    if (!authRateLimit(`admrp:${req.ip || 'anon'}`)) {
      res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
      return;
    }
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      const resetCode = typeof req.body?.reset_code === 'string' ? req.body.reset_code : '';
      const newPassword = typeof req.body?.new_password === 'string' ? req.body.new_password : '';
      const result = workspaceStore.confirmAdminPasswordReset({
        email,
        reset_code: resetCode,
        new_password: newPassword,
      });
      res.json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to reset administrator password',
      });
    }
  });

  app.get('/api/admin/session', (req: Request, res: Response) => {
    const token = extractAdminToken(req) ?? '';
    if (!workspaceStore.verifyAdminSession(token)) {
      res.status(401).json({ authenticated: false, error: 'Administrator session required.' });
      return;
    }
    res.json({ authenticated: true });
  });

  app.get('/api/admin/starter-config', (req: Request, res: Response) => {
    const adminToken = extractAdminToken(req);
    if (!adminToken || !workspaceStore.verifyAdminSession(adminToken)) {
      res.status(401).json({ error: 'Administrator Bearer session token is required.' });
      return;
    }
    res.json(workspaceStore.getStarterConfig());
  });

  app.patch('/api/admin/starter-config', (req: Request, res: Response) => {
    try {
      const adminToken = extractAdminToken(req);
      if (!adminToken) {
        res.status(401).json({ error: 'Administrator Bearer session token is required.' });
        return;
      }
      const schema = z.object({
        starter_quota_bytes: z.coerce.number().int().min(1024 * 1024).max(100 * 1024 * 1024 * 1024),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid starter storage quota.' });
        return;
      }
      const config = workspaceStore.updateStarterConfig(
        parsed.data.starter_quota_bytes,
        adminToken,
      );
      res.json(config);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Unable to update starter config' });
    }
  });

  app.patch('/api/admin/plans/:planId', (req: Request, res: Response) => {
    try {
      const adminToken = extractAdminToken(req);
      if (!adminToken) {
        res.status(401).json({ error: 'Administrator Bearer session token is required.' });
        return;
      }
      const patchSchema = z.object({
        name: z.string().trim().min(1).max(80).optional(),
        audience_label: z.string().trim().min(1).max(200).optional(),
        max_cloud_accounts: z.coerce.number().int().min(1).max(500).optional(),
        vault_quota_bytes: z.coerce.number().int().min(0).optional(),
        price_ngn_monthly: z.coerce.number().int().min(0).optional(),
        price_ngn_annual: z.coerce.number().int().min(0).optional(),
        grace_period_days: z.coerce.number().int().min(0).max(365).optional(),
        retention_days: z.coerce.number().int().min(0).max(365).optional(),
        version_history_days: z.coerce.number().int().min(0).max(365).optional(),
        duplicate_copy_protection: z.boolean().optional(),
        lossless_dedup_tools: z.boolean().optional(),
        enhanced_recovery: z.boolean().optional(),
        billing_intervals: z.array(z.enum(['monthly', 'annual'])).min(1).optional(),
      });
      const parsed = patchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid plan configuration.' });
        return;
      }
      const plan = workspaceStore.updatePlanConfig(
        String(req.params.planId),
        parsed.data,
        adminToken,
      );
      res.json({ plan });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Unable to update plan config' });
    }
  });

  app.post('/api/admin/plans', (req: Request, res: Response) => {
    try {
      const adminToken = extractAdminToken(req);
      if (!adminToken) {
        res.status(401).json({ error: 'Administrator Bearer session token is required.' });
        return;
      }
      const createPlanSchema = z.object({
        id: z.string().trim().min(1).max(40),
        name: z.string().trim().min(1).max(80),
        tier_code: z.enum(['stone', 'gold', 'diamond']).default('gold'),
        audience_label: z.string().trim().max(200).optional().default('Custom configured storage tier'),
        max_cloud_accounts: z.coerce.number().int().min(1).max(500).default(10),
        vault_quota_bytes: z.coerce.number().int().min(0).default(0),
        price_ngn_monthly: z.coerce.number().int().min(0).default(0),
        price_ngn_annual: z.coerce.number().int().min(0).default(0),
        grace_period_days: z.coerce.number().int().min(0).max(365).default(14),
        retention_days: z.coerce.number().int().min(0).max(365).default(30),
      });
      const parsed = createPlanSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid custom plan payload.' });
        return;
      }
      const plan = workspaceStore.createCustomPlan(parsed.data, adminToken);
      res.status(201).json({ plan });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Unable to create custom plan' });
    }
  });

  app.get('/api/admin/users', (req: Request, res: Response) => {
    try {
      const adminToken = extractAdminToken(req);
      if (!adminToken) {
        res.status(401).json({ error: 'Administrator authentication is required.' });
        return;
      }
      const users = workspaceStore.listUsersForAdmin(adminToken);
      res.json({ users });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 403;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Forbidden' });
    }
  });

  app.post('/api/admin/users/:userId/subscription', (req: Request, res: Response) => {
    try {
      const adminToken = extractAdminToken(req);
      if (!adminToken) {
        res.status(401).json({ error: 'Administrator authentication is required.' });
        return;
      }
      const schema = z.object({
        plan_id: z.string().trim().min(1).max(64),
        status: z
          .enum(['active', 'grace_period', 'expired', 'cancelled', 'free'])
          .default('active'),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid user subscription assignment payload.' });
        return;
      }
      const result = workspaceStore.assignUserSubscriptionByAdmin(
        adminToken,
        String(req.params.userId),
        parsed.data,
      );
      res.json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to assign user subscription',
      });
    }
  });

  /* ==========================================================================
     FILES, BACKUPS, RECOVERY & SVI ASSISTANT (STORAGE DISABLED FOR LAUNCH)
     ========================================================================== */
  app.post('/api/files/upload', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'file uploads');
  });

  app.patch('/api/files/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'file operations');
  });

  app.delete('/api/files/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'file deletions');
  });

  app.post('/api/backups/retry/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'backup runs and retries');
  });

  app.post('/api/backups/exclusions', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'device backup rules');
  });

  app.delete('/api/backups/exclusions/:id', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'device backup rules');
  });

  app.post('/api/recovery/jobs', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    sendStorageUnavailable(res, 'recovery operations');
  });

  app.post('/api/svi/chat', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    if (!checkSviRateLimit(profile.user_id)) {
      res.status(429).json({ error: 'Rate limit exceeded (20 requests/min). Please wait a moment.' });
      return;
    }
    const message = req.body?.message;
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    if (!message || typeof message !== 'string' || message.trim().length === 0 || message.length > 2000) {
      res.status(400).json({ error: 'Provide a non-empty message under 2000 characters.' });
      return;
    }
    try {
      const reply = await runSviChat({
        userId: profile.user_id,
        message: message.trim(),
        history,
      });
      res.json(reply);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 502;
      const msg = err instanceof Error ? err.message : 'SVI service unavailable';
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/svi/confirm', async (req: Request, res: Response) => {
    const profile = await requireUserSession(req, res);
    if (!profile) return;
    try {
      const { action_id, decision } = req.body ?? {};
      if (!action_id || typeof action_id !== 'string') {
        res.status(400).json({ error: 'action_id is required' });
        return;
      }
      if (decision === 'cancel') {
        workspaceStore.cancelSviAction(action_id, profile.user_id);
        res.json({ cancelled: true });
        return;
      }
      const outcome = await workspaceStore.confirmSviAction(action_id, profile.user_id);
      res.json({ confirmed: true, ...outcome });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Confirmation failed' });
    }
  });

  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (attachVite) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexFile = path.join(distDir, 'index.html');
    if (fs.existsSync(indexFile)) {
      app.use(express.static(distDir, { index: 'index.html' }));
      app.get('*', (_req: Request, res: Response) => {
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
        res.sendFile(indexFile);
      });
    } else {
      app.get('/', (_req: Request, res: Response) => {
        res.json({
          status: 'ok',
          service: 'sky-vault-api',
          frontend_url: process.env.FRONTEND_URL?.trim() || process.env.APP_URL?.trim() || null,
        });
      });
      app.get('*', (_req: Request, res: Response) => {
        res.status(404).json({ error: 'Not found. Access the Sky Vault web app via its configured frontend URL.' });
      });
    }
  }

  // Global sanitized error handler (must remain 4-arg middleware after routes)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';
    const status = (err as Error & { statusCode?: number })?.statusCode ?? 500;
    const message =
      status >= 500
        ? 'An internal server error occurred.'
        : err instanceof Error
          ? err.message
          : 'Request failed.';
    if (status >= 500) {
      console.error(
        `[HTTP_ERR] ${JSON.stringify({
          requestId,
          method: req.method,
          path: req.originalUrl.split('?')[0],
          status,
          error: err instanceof Error ? err.message : String(err),
        })}`,
      );
    }
    if (!res.headersSent) {
      res.status(status).json({ error: message, requestId });
    }
  });

  return app;
}

async function startServer() {
  const app = await createApp({ attachVite: process.env.NODE_ENV !== 'production' });
  const port = Number(process.env.PORT ?? 3000);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Sky Vault server listening on http://0.0.0.0:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (!process.env.VITEST) {
  startServer().catch((err) => {
    console.error('Failed to start Sky Vault server:', err);
    process.exit(1);
  });
}
