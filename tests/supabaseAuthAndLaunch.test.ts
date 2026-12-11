import http from 'node:http';
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server.ts';
import {
  buildDefaultDashboardData,
  buildDefaultUserSettings,
  normalizeServerSupabaseUrl,
  setSupabaseServiceTestAdapter,
  type SupabaseDataAdapter,
  type VerifiedSupabaseUser,
} from '../server/supabaseService.ts';
import { normalizeSupabaseUrl } from '../src/lib/supabase.ts';
import { workspaceStore } from '../server/workspaceStore.ts';
import type {
  ProfileRecord,
  UserDashboardDataRecord,
  UserSettingsRecord,
} from '../src/types/skyvault.ts';

function createInMemorySupabaseAdapter(): {
  tokens: Map<string, VerifiedSupabaseUser>;
  profiles: Map<string, ProfileRecord>;
  settings: Map<string, UserSettingsRecord>;
  dashboards: Map<string, UserDashboardDataRecord>;
  adapter: SupabaseDataAdapter;
} {
  const tokens = new Map<string, VerifiedSupabaseUser>();
  const profiles = new Map<string, ProfileRecord>();
  const settings = new Map<string, UserSettingsRecord>();
  const dashboards = new Map<string, UserDashboardDataRecord>();

  function ensureLocal(user: VerifiedSupabaseUser) {
    if (!profiles.has(user.id)) {
      profiles.set(user.id, {
        user_id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: 'user',
        plan_id: 'free',
        theme_preference: 'system',
        vault_used_bytes: 0,
      });
    }
    if (!settings.has(user.id)) {
      settings.set(user.id, buildDefaultUserSettings(user.id));
    }
    if (!dashboards.has(user.id)) {
      dashboards.set(user.id, buildDefaultDashboardData(user.id));
    }
    return {
      profile: profiles.get(user.id)!,
      user_settings: settings.get(user.id)!,
      user_dashboard_data: dashboards.get(user.id)!,
    };
  }

  const adapter: SupabaseDataAdapter = {
    async verifyToken(token) {
      return tokens.get(token) ?? null;
    },
    async ensureRecords(user) {
      return ensureLocal(user);
    },
    async getProfile(user) {
      return ensureLocal(user).profile;
    },
    async updateProfile(userId, patch) {
      const existing = profiles.get(userId);
      if (!existing) throw new Error('Profile not found');
      const next: ProfileRecord = {
        ...existing,
        ...(patch.full_name ? { full_name: patch.full_name } : {}),
        ...(patch.theme_preference ? { theme_preference: patch.theme_preference } : {}),
      };
      profiles.set(userId, next);
      return next;
    },
    async getSettings(user) {
      return ensureLocal(user).user_settings;
    },
    async updateSettings(userId, patch) {
      const existing = settings.get(userId) ?? buildDefaultUserSettings(userId);
      const next: UserSettingsRecord = {
        ...existing,
        ...patch,
        user_id: userId,
      };
      settings.set(userId, next);
      return next;
    },
    async getDashboardData(user) {
      return ensureLocal(user).user_dashboard_data;
    },
    async updateDashboardData(userId, patch) {
      const existing = dashboards.get(userId) ?? buildDefaultDashboardData(userId);
      const next: UserDashboardDataRecord = {
        ...existing,
        ...patch,
        user_id: userId,
      };
      dashboards.set(userId, next);
      return next;
    },
    async deleteUser(userId) {
      profiles.delete(userId);
      settings.delete(userId);
      dashboards.delete(userId);
    },
  };

  return { tokens, profiles, settings, dashboards, adapter };
}

async function startTestServer() {
  const app = await createApp({ attachVite: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral test server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('Supabase Auth, Per-User Persistence, RLS Scoping & Initial Launch Gating', () => {
  const envBackup = { ...process.env };
  let serverClose: (() => Promise<void>) | null = null;
  const createdIds: string[] = [];

  beforeEach(() => {
    process.env.VITE_SUPABASE_URL = 'https://example-project.supabase.co';
    process.env.VITE_SUPABASE_ANON_KEY = 'anon-test-key';
    process.env.SUPABASE_URL = 'https://example-project.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret-do-not-leak';
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.FLUTTERWAVE_SECRET_KEY;
  });

  afterEach(async () => {
    setSupabaseServiceTestAdapter(null);
    if (serverClose) {
      await serverClose();
      serverClose = null;
    }
    for (const uid of createdIds.splice(0)) {
      workspaceStore.deleteUserAccount(uid);
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, envBackup);
  });

  it('serves /api/health without requiring SKYVAULT_DATA_DIR or S3 credentials and never leaks service role key', async () => {
    process.env.SKYVAULT_DATA_DIR = '/nonexistent-readonly-path-check/skyvault';
    delete process.env.SKYVAULT_S3_ACCESS_KEY;
    delete process.env.STARTER_S3_ACCESS_KEY;

    const srv = await startTestServer();
    serverClose = srv.close;

    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson.status).toBe('ok');
    expect(healthJson.storage_integrations_enabled).toBe(false);
    expect(JSON.stringify(healthJson)).not.toContain('service-role-secret-do-not-leak');

    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_ANON_KEY;
    process.env.SUPABASE_URL = 'https://example-project.supabase.co';
    process.env.SUPABASE_ANON_KEY = 'anon-test-key';

    const bootRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap`);
    expect(bootRes.status).toBe(200);
    const bootJson = await bootRes.json();
    expect(bootJson.mode).toBe('supabase');
    expect(bootJson.supabase_configured).toBe(true);
    expect(bootJson.supabase_url).toBe('https://example-project.supabase.co');
    expect(bootJson.supabase_anon_key).toBe('anon-test-key');
    expect(JSON.stringify(bootJson)).not.toContain('service-role-secret-do-not-leak');
  });

  it('normalizes Supabase URLs that accidentally include /rest/v1, /auth/v1, trailing slashes, or quotes', async () => {
    expect(normalizeSupabaseUrl('https://example-project.supabase.co/rest/v1/')).toBe(
      'https://example-project.supabase.co',
    );
    expect(normalizeSupabaseUrl('"https://example-project.supabase.co/auth/v1"')).toBe(
      'https://example-project.supabase.co',
    );
    expect(normalizeServerSupabaseUrl('example-project.supabase.co/rest/v1')).toBe(
      'https://example-project.supabase.co',
    );

    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_ANON_KEY;
    process.env.SUPABASE_URL = 'https://example-project.supabase.co/rest/v1';
    process.env.SUPABASE_ANON_KEY = '"anon-test-key"';

    const srv = await startTestServer();
    serverClose = srv.close;

    const bootRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap`);
    expect(bootRes.status).toBe(200);
    const bootJson = await bootRes.json();
    expect(bootJson.supabase_url).toBe('https://example-project.supabase.co');
    expect(bootJson.supabase_anon_key).toBe('anon-test-key');
  });

  it('retires competing local and Firebase auth endpoints and rejects unauthenticated protected requests', async () => {
    const store = createInMemorySupabaseAdapter();
    setSupabaseServiceTestAdapter(store.adapter);

    const srv = await startTestServer();
    serverClose = srv.close;

    const legacyRegister = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Test', email: 'test@example.com', password: 'Password123' }),
    });
    expect(legacyRegister.status).toBe(410);

    const legacyLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-admin@example.com', password: 'Password123' }),
    });
    expect(legacyLogin.status).toBe(410);

    const firebaseSession = await fetch(`${srv.baseUrl}/api/auth/firebase-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id_token: 'fake-firebase-token' }),
    });
    expect(firebaseSession.status).toBe(410);

    for (const path of ['/api/auth/me', '/api/workspace', '/api/settings', '/api/dashboard']) {
      const unauth = await fetch(`${srv.baseUrl}${path}`);
      expect(unauth.status).toBe(401);

      const badAuth = await fetch(`${srv.baseUrl}${path}`, {
        headers: { Authorization: 'Bearer invalid.jwt.token.here' },
      });
      expect(badAuth.status).toBe(401);
    }
  });

  it('auto-provisions and isolates profiles, settings, and dashboard data per verified Supabase user and ignores client user_id tampering', async () => {
    const store = createInMemorySupabaseAdapter();
    const uidA = `supa-user-a-${crypto.randomUUID()}`;
    const uidB = `supa-user-b-${crypto.randomUUID()}`;
    createdIds.push(uidA, uidB);

    const tokenA = 'header.payloadA.signatureA_token_value';
    const tokenB = 'header.payloadB.signatureB_token_value';

    store.tokens.set(tokenA, {
      id: uidA,
      email: 'alice@example.com',
      full_name: 'Alice Vault',
      email_confirmed: true,
    });
    store.tokens.set(tokenB, {
      id: uidB,
      email: 'bob@example.com',
      full_name: 'Bob Vault',
      email_confirmed: true,
    });

    setSupabaseServiceTestAdapter(store.adapter);

    const srv = await startTestServer();
    serverClose = srv.close;

    // 1. Exchange Supabase session for User A & verify records auto-created
    const sessionResA = await fetch(`${srv.baseUrl}/api/auth/supabase-session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({}),
    });
    expect(sessionResA.status).toBe(200);
    const sessionJsonA = await sessionResA.json();
    expect(sessionJsonA.profile.user_id).toBe(uidA);
    expect(sessionJsonA.user_settings.user_id).toBe(uidA);
    expect(sessionJsonA.user_dashboard_data.user_id).toBe(uidA);

    // 2. User A updates settings & dashboard (even if payload attempts to pass user_id: uidB!)
    const patchSettings = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        user_id: uidB,
        default_section: 'settings',
        compact_mode: true,
        email_notifications: false,
      }),
    });
    expect(patchSettings.status).toBe(200);
    const settingsJson = await patchSettings.json();
    expect(settingsJson.user_settings.user_id).toBe(uidA);
    expect(settingsJson.user_settings.default_section).toBe('settings');
    expect(settingsJson.user_settings.compact_mode).toBe(true);

    const patchDashboard = await fetch(`${srv.baseUrl}/api/dashboard`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        user_id: uidB,
        workspace_title: 'Alice Private Workspace',
        dashboard_note: 'Private note for Alice only',
        saved_items: [
          {
            id: 'item-1',
            title: 'Verify Supabase backup checklist',
            category: 'checklist',
            completed: true,
          },
        ],
      }),
    });
    expect(patchDashboard.status).toBe(200);
    const dashJson = await patchDashboard.json();
    expect(dashJson.user_dashboard_data.user_id).toBe(uidA);
    expect(dashJson.user_dashboard_data.workspace_title).toBe('Alice Private Workspace');

    // 3. Re-fetch workspace with User A token (simulating page reload / re-login)
    const reloadA = await fetch(`${srv.baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(reloadA.status).toBe(200);
    const wsA = await reloadA.json();
    expect(wsA.mode).toBe('supabase');
    expect(wsA.user_settings.compact_mode).toBe(true);
    expect(wsA.user_dashboard_data.workspace_title).toBe('Alice Private Workspace');
    expect(wsA.user_dashboard_data.saved_items).toHaveLength(1);
    expect(wsA.feature_flags.storage_integrations_enabled).toBe(false);

    // 4. User B signs in and has completely isolated default dashboard & settings
    const wsResB = await fetch(`${srv.baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(wsResB.status).toBe(200);
    const wsB = await wsResB.json();
    expect(wsB.profile.user_id).toBe(uidB);
    expect(wsB.user_dashboard_data.workspace_title).toBe('My Sky Vault');
    expect(wsB.user_dashboard_data.dashboard_note).toBe('');
    expect(wsB.user_dashboard_data.saved_items).toHaveLength(0);
    expect(wsB.user_settings.compact_mode).toBe(false);
  });

  it('temporarily blocks external storage, uploads, device backups, recovery, Flutterwave, and unconfigured payments', async () => {
    const store = createInMemorySupabaseAdapter();
    const uid = `supa-user-gate-${crypto.randomUUID()}`;
    createdIds.push(uid);
    const token = 'header.payloadGate.signatureGate_token';
    store.tokens.set(token, {
      id: uid,
      email: 'gate@example.com',
      full_name: 'Gate Tester',
      email_confirmed: true,
    });
    setSupabaseServiceTestAdapter(store.adapter);

    const srv = await startTestServer();
    serverClose = srv.close;

    const storageBlockedEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'POST', path: '/api/pooled/accounts', body: { label: 'R2' } },
      { method: 'POST', path: '/api/pooled/upload', body: { fileName: 'a.txt' } },
      { method: 'POST', path: '/api/cloud-accounts/connect-key', body: { provider: 's3_custom' } },
      { method: 'POST', path: '/api/cloud-accounts/google_drive/connect', body: {} },
      { method: 'POST', path: '/api/native-storage/upload', body: { name: 'a.txt' } },
      { method: 'POST', path: '/api/device-backup/uploads/init', body: { fileName: 'a.txt', totalSize: 10 } },
      { method: 'POST', path: '/api/files/upload', body: { name: 'a.txt' } },
      { method: 'POST', path: '/api/recovery/jobs', body: { target_type: 'integrity_check', file_ids: ['1'] } },
    ];

    for (const ep of storageBlockedEndpoints) {
      const resp = await fetch(`${srv.baseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(ep.body ?? {}),
      });
      expect(resp.status).toBe(503);
      const data = await resp.json();
      expect(data.code).toBe('STORAGE_UNAVAILABLE');
    }

    // Flutterwave must be disabled
    const fwCheckout = await fetch(`${srv.baseUrl}/api/subscriptions/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ plan_id: 'premium', gateway: 'flutterwave' }),
    });
    expect(fwCheckout.status).toBe(503);
    const fwJson = await fwCheckout.json();
    expect(fwJson.code).toBe('FLUTTERWAVE_DISABLED');

    // Paystack without PAYSTACK_SECRET_KEY must NOT activate paid plan
    const psCheckout = await fetch(`${srv.baseUrl}/api/subscriptions/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ plan_id: 'premium', gateway: 'paystack' }),
    });
    expect(psCheckout.status).toBe(428);

    const wsAfter = await fetch(`${srv.baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const wsJson = await wsAfter.json();
    expect(wsJson.profile.plan_id).toBe('free');
    expect(wsJson.entitlements.has_native_vault_access).toBe(false);
  });
});
