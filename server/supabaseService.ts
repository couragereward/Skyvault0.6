import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  AppSectionId,
  DashboardSavedItem,
  ProfileRecord,
  ThemePreference,
  UserDashboardDataRecord,
  UserSettingsRecord,
} from '../src/types/skyvault.ts';

export interface VerifiedSupabaseUser {
  id: string;
  email: string;
  full_name: string;
  email_confirmed: boolean;
}

export interface SupabaseDataAdapter {
  verifyToken: (token: string) => Promise<VerifiedSupabaseUser | null>;
  ensureRecords: (user: VerifiedSupabaseUser) => Promise<{
    profile: ProfileRecord;
    user_settings: UserSettingsRecord;
    user_dashboard_data: UserDashboardDataRecord;
  }>;
  getProfile: (user: VerifiedSupabaseUser) => Promise<ProfileRecord>;
  updateProfile: (
    userId: string,
    patch: { full_name?: string; theme_preference?: ThemePreference },
  ) => Promise<ProfileRecord>;
  getSettings: (user: VerifiedSupabaseUser) => Promise<UserSettingsRecord>;
  updateSettings: (
    userId: string,
    patch: Partial<
      Pick<
        UserSettingsRecord,
        'theme_preference' | 'default_section' | 'email_notifications' | 'security_alerts' | 'compact_mode' | 'preferences'
      >
    >,
  ) => Promise<UserSettingsRecord>;
  getDashboardData: (user: VerifiedSupabaseUser) => Promise<UserDashboardDataRecord>;
  updateDashboardData: (
    userId: string,
    patch: Partial<
      Pick<
        UserDashboardDataRecord,
        'workspace_title' | 'dashboard_note' | 'pinned_sections' | 'saved_items' | 'dashboard_state'
      >
    >,
  ) => Promise<UserDashboardDataRecord>;
  deleteUser: (userId: string) => Promise<void>;
}

const VALID_SECTIONS: ReadonlySet<AppSectionId> = new Set<AppSectionId>([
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
]);

const DEFAULT_PINNED_SECTIONS: AppSectionId[] = ['drawers', 'settings', 'plans'];

let cachedAdminClient: SupabaseClient | null = null;
let cachedAdminKey = '';
let testAdapterOverride: SupabaseDataAdapter | null = null;

export function setSupabaseServiceTestAdapter(adapter: SupabaseDataAdapter | null): void {
  if (process.env.NODE_ENV === 'production' && !process.env.VITEST) {
    throw new Error('Test adapter cannot be overridden in production.');
  }
  testAdapterOverride = adapter;
}

export function normalizeServerSupabaseUrl(raw?: string | null): string {
  let value = (raw || '').trim().replace(/^['"]|['"]$/g, '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }
  try {
    const parsed = new URL(value);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (
      parsed.hostname.endsWith('.supabase.co') ||
      parsed.hostname.endsWith('.supabase.in') ||
      /^\/(rest|auth|storage|functions|realtime|graphql)\/v1(\/.*)?$/i.test(cleanPath)
    ) {
      return parsed.origin;
    }
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return value.replace(/\/+$/, '');
  }
}

export function getSupabaseUrl(): string {
  return normalizeServerSupabaseUrl(
    process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '',
  );
}

export function getSupabaseAnonKey(): string {
  return (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

export function getSupabaseServiceRoleKey(): string {
  return (process.env.SUPABASE_SERVICE_ROLE_KEY || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

export function isSupabaseClientConfigured(): boolean {
  return Boolean(getSupabaseUrl() && (getSupabaseAnonKey() || getSupabaseServiceRoleKey()));
}

export function isSupabaseAdminConfigured(): boolean {
  return Boolean(getSupabaseUrl() && getSupabaseServiceRoleKey());
}

function getAdminClient(): SupabaseClient | null {
  const url = getSupabaseUrl();
  const serviceKey = getSupabaseServiceRoleKey();
  if (!url || !serviceKey) return null;
  const cacheSig = `${url}::${serviceKey}`;
  if (cachedAdminClient && cachedAdminKey === cacheSig) {
    return cachedAdminClient;
  }
  cachedAdminClient = createClient(url, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
  cachedAdminKey = cacheSig;
  return cachedAdminClient;
}

export function deriveFallbackFullName(email: string, meta?: Record<string, unknown>): string {
  const raw =
    (typeof meta?.full_name === 'string' && meta.full_name) ||
    (typeof meta?.name === 'string' && meta.name) ||
    email.split('@')[0] ||
    'Sky Vault User';
  const clean = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
  return clean.length >= 2 ? clean : 'Sky Vault User';
}

export function sanitizePinnedSections(input: unknown): AppSectionId[] {
  if (!Array.isArray(input)) return [...DEFAULT_PINNED_SECTIONS];
  const seen = new Set<AppSectionId>();
  for (const item of input) {
    if (typeof item === 'string' && VALID_SECTIONS.has(item as AppSectionId)) {
      seen.add(item as AppSectionId);
    }
    if (seen.size >= 11) break;
  }
  return Array.from(seen);
}

export function sanitizeSavedItems(input: unknown): DashboardSavedItem[] {
  if (!Array.isArray(input)) return [];
  const clean: DashboardSavedItem[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : '';
    const title =
      typeof obj.title === 'string' ? obj.title.trim().replace(/\s+/g, ' ').slice(0, 140) : '';
    if (!id || !title) continue;
    const category =
      obj.category === 'note' || obj.category === 'checklist' || obj.category === 'bookmark'
        ? obj.category
        : 'checklist';
    clean.push({
      id,
      title,
      category,
      completed: Boolean(obj.completed),
      created_at:
        typeof obj.created_at === 'string' && obj.created_at
          ? obj.created_at
          : new Date().toISOString(),
    });
    if (clean.length >= 50) break;
  }
  return clean;
}

export function buildDefaultUserSettings(
  userId: string,
  theme: ThemePreference = 'system',
): UserSettingsRecord {
  return {
    user_id: userId,
    theme_preference: theme,
    default_section: 'dashboard',
    email_notifications: true,
    security_alerts: true,
    compact_mode: false,
    preferences: {},
  };
}

export function buildDefaultDashboardData(userId: string): UserDashboardDataRecord {
  return {
    user_id: userId,
    workspace_title: 'My Sky Vault',
    dashboard_note: '',
    pinned_sections: [...DEFAULT_PINNED_SECTIONS],
    saved_items: [],
    dashboard_state: {},
  };
}

export async function verifySupabaseAccessToken(
  token: string,
): Promise<VerifiedSupabaseUser | null> {
  if (!token || typeof token !== 'string' || token.trim().length < 16) return null;
  if (testAdapterOverride) {
    return testAdapterOverride.verifyToken(token.trim());
  }

  const url = getSupabaseUrl();
  const serviceKey = getSupabaseServiceRoleKey();
  const anonKey = getSupabaseAnonKey();
  const apiKey = serviceKey || anonKey;
  if (!url || !apiKey) return null;

  const adminClient = getAdminClient();
  if (adminClient) {
    try {
      const { data, error } = await adminClient.auth.getUser(token.trim());
      if (!error && data?.user?.id && data?.user?.email) {
        return {
          id: data.user.id,
          email: data.user.email.trim().toLowerCase(),
          full_name: deriveFallbackFullName(data.user.email, data.user.user_metadata),
          email_confirmed: Boolean(data.user.email_confirmed_at || data.user.confirmed_at),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  try {
    const resp = await fetch(`${url}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token.trim()}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const raw = (await resp.json()) as {
      id?: string;
      email?: string;
      email_confirmed_at?: string | null;
      confirmed_at?: string | null;
      user_metadata?: Record<string, unknown>;
    };
    if (!raw?.id || !raw?.email) return null;
    return {
      id: raw.id,
      email: raw.email.trim().toLowerCase(),
      full_name: deriveFallbackFullName(raw.email, raw.user_metadata),
      email_confirmed: Boolean(raw.email_confirmed_at || raw.confirmed_at),
    };
  } catch {
    return null;
  }
}

function mapProfileRow(row: Record<string, unknown>, fallback: VerifiedSupabaseUser): ProfileRecord {
  const themeRaw = row.theme_preference;
  const theme: ThemePreference =
    themeRaw === 'light' || themeRaw === 'dark' || themeRaw === 'system' ? themeRaw : 'system';
  return {
    user_id: String(row.user_id || fallback.id),
    email: String(row.email || fallback.email).toLowerCase(),
    full_name:
      typeof row.full_name === 'string' && row.full_name.trim().length >= 2
        ? row.full_name.trim()
        : fallback.full_name,
    role: row.role === 'admin' ? 'admin' : 'user',
    plan_id: typeof row.plan_id === 'string' && row.plan_id ? row.plan_id : 'free',
    theme_preference: theme,
    vault_used_bytes: Number(row.vault_used_bytes || 0),
  };
}

function mapSettingsRow(row: Record<string, unknown>, userId: string): UserSettingsRecord {
  const themeRaw = row.theme_preference;
  const theme: ThemePreference =
    themeRaw === 'light' || themeRaw === 'dark' || themeRaw === 'system' ? themeRaw : 'system';
  const sectionRaw = row.default_section;
  const defaultSection: AppSectionId =
    typeof sectionRaw === 'string' && VALID_SECTIONS.has(sectionRaw as AppSectionId)
      ? (sectionRaw as AppSectionId)
      : 'dashboard';
  return {
    user_id: String(row.user_id || userId),
    theme_preference: theme,
    default_section: defaultSection,
    email_notifications: row.email_notifications !== false,
    security_alerts: row.security_alerts !== false,
    compact_mode: Boolean(row.compact_mode),
    preferences:
      row.preferences && typeof row.preferences === 'object' && !Array.isArray(row.preferences)
        ? (row.preferences as Record<string, unknown>)
        : {},
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

function mapDashboardRow(row: Record<string, unknown>, userId: string): UserDashboardDataRecord {
  return {
    user_id: String(row.user_id || userId),
    workspace_title:
      typeof row.workspace_title === 'string' && row.workspace_title.trim()
        ? row.workspace_title.trim().slice(0, 80)
        : 'My Sky Vault',
    dashboard_note:
      typeof row.dashboard_note === 'string' ? row.dashboard_note.slice(0, 4000) : '',
    pinned_sections: sanitizePinnedSections(row.pinned_sections),
    saved_items: sanitizeSavedItems(row.saved_items),
    dashboard_state:
      row.dashboard_state &&
      typeof row.dashboard_state === 'object' &&
      !Array.isArray(row.dashboard_state)
        ? (row.dashboard_state as Record<string, unknown>)
        : {},
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

export async function ensureUserSupabaseRecords(user: VerifiedSupabaseUser): Promise<{
  profile: ProfileRecord;
  user_settings: UserSettingsRecord;
  user_dashboard_data: UserDashboardDataRecord;
} | null> {
  if (testAdapterOverride) {
    return testAdapterOverride.ensureRecords(user);
  }

  const admin = getAdminClient();
  if (!admin) return null;

  // Ensure profile row exists
  const existingProfile = await admin
    .from('profiles')
    .select('user_id,email,full_name,role,plan_id,theme_preference,vault_used_bytes')
    .eq('user_id', user.id)
    .maybeSingle();

  let profileRow = existingProfile.data as Record<string, unknown> | null;
  if (!profileRow && !existingProfile.error) {
    const inserted = await admin
      .from('profiles')
      .upsert(
        {
          user_id: user.id,
          email: user.email,
          full_name: user.full_name,
          role: 'user',
          plan_id: 'free',
          theme_preference: 'system',
          vault_used_bytes: 0,
        },
        { onConflict: 'user_id' },
      )
      .select('user_id,email,full_name,role,plan_id,theme_preference,vault_used_bytes')
      .single();
    if (!inserted.error && inserted.data) {
      profileRow = inserted.data as Record<string, unknown>;
    }
  }

  // Ensure user_settings row exists
  const existingSettings = await admin
    .from('user_settings')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  let settingsRow = existingSettings.data as Record<string, unknown> | null;
  if (!settingsRow && !existingSettings.error) {
    const inserted = await admin
      .from('user_settings')
      .upsert(buildDefaultUserSettings(user.id), { onConflict: 'user_id' })
      .select('*')
      .single();
    if (!inserted.error && inserted.data) {
      settingsRow = inserted.data as Record<string, unknown>;
    }
  }

  // Ensure user_dashboard_data row exists
  const existingDashboard = await admin
    .from('user_dashboard_data')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  let dashboardRow = existingDashboard.data as Record<string, unknown> | null;
  if (!dashboardRow && !existingDashboard.error) {
    const inserted = await admin
      .from('user_dashboard_data')
      .upsert(buildDefaultDashboardData(user.id), { onConflict: 'user_id' })
      .select('*')
      .single();
    if (!inserted.error && inserted.data) {
      dashboardRow = inserted.data as Record<string, unknown>;
    }
  }

  return {
    profile: profileRow
      ? mapProfileRow(profileRow, user)
      : {
          user_id: user.id,
          email: user.email,
          full_name: user.full_name,
          role: 'user',
          plan_id: 'free',
          theme_preference: 'system',
          vault_used_bytes: 0,
        },
    user_settings: settingsRow
      ? mapSettingsRow(settingsRow, user.id)
      : buildDefaultUserSettings(user.id),
    user_dashboard_data: dashboardRow
      ? mapDashboardRow(dashboardRow, user.id)
      : buildDefaultDashboardData(user.id),
  };
}

export async function updateUserProfileInSupabase(
  userId: string,
  patch: { full_name?: string; theme_preference?: ThemePreference },
): Promise<ProfileRecord | null> {
  if (testAdapterOverride) {
    return testAdapterOverride.updateProfile(userId, patch);
  }
  const admin = getAdminClient();
  if (!admin) return null;

  const updateBody: Record<string, unknown> = {};
  if (typeof patch.full_name === 'string') {
    const clean = patch.full_name.trim().replace(/\s+/g, ' ');
    if (clean.length < 2 || clean.length > 80) {
      throw new Error('Full name must be between 2 and 80 characters.');
    }
    updateBody.full_name = clean;
  }
  if (
    patch.theme_preference &&
    ['light', 'dark', 'system'].includes(patch.theme_preference)
  ) {
    updateBody.theme_preference = patch.theme_preference;
  }
  if (Object.keys(updateBody).length === 0) return null;

  const { data, error } = await admin
    .from('profiles')
    .update(updateBody)
    .eq('user_id', userId)
    .select('user_id,email,full_name,role,plan_id,theme_preference,vault_used_bytes')
    .single();
  if (error || !data) {
    throw new Error(error?.message || 'Unable to update profile in Supabase.');
  }

  if (updateBody.theme_preference) {
    await admin
      .from('user_settings')
      .update({ theme_preference: updateBody.theme_preference })
      .eq('user_id', userId);
  }

  return mapProfileRow(data as Record<string, unknown>, {
    id: userId,
    email: String((data as Record<string, unknown>).email || ''),
    full_name: String((data as Record<string, unknown>).full_name || 'Sky Vault User'),
    email_confirmed: true,
  });
}

export async function updateUserSettingsInSupabase(
  userId: string,
  patch: Partial<
    Pick<
      UserSettingsRecord,
      'theme_preference' | 'default_section' | 'email_notifications' | 'security_alerts' | 'compact_mode' | 'preferences'
    >
  >,
): Promise<UserSettingsRecord | null> {
  if (testAdapterOverride) {
    return testAdapterOverride.updateSettings(userId, patch);
  }
  const admin = getAdminClient();
  if (!admin) return null;

  const updateBody: Record<string, unknown> = {};
  if (
    patch.theme_preference &&
    ['light', 'dark', 'system'].includes(patch.theme_preference)
  ) {
    updateBody.theme_preference = patch.theme_preference;
  }
  if (patch.default_section && VALID_SECTIONS.has(patch.default_section)) {
    updateBody.default_section = patch.default_section;
  }
  if (typeof patch.email_notifications === 'boolean') {
    updateBody.email_notifications = patch.email_notifications;
  }
  if (typeof patch.security_alerts === 'boolean') {
    updateBody.security_alerts = patch.security_alerts;
  }
  if (typeof patch.compact_mode === 'boolean') {
    updateBody.compact_mode = patch.compact_mode;
  }
  if (
    patch.preferences &&
    typeof patch.preferences === 'object' &&
    !Array.isArray(patch.preferences)
  ) {
    updateBody.preferences = patch.preferences;
  }

  const { data, error } = await admin
    .from('user_settings')
    .upsert({ user_id: userId, ...updateBody }, { onConflict: 'user_id' })
    .select('*')
    .single();
  if (error || !data) {
    throw new Error(error?.message || 'Unable to save user settings in Supabase.');
  }
  if (updateBody.theme_preference) {
    await admin
      .from('profiles')
      .update({ theme_preference: updateBody.theme_preference })
      .eq('user_id', userId);
  }
  return mapSettingsRow(data as Record<string, unknown>, userId);
}

export async function getUserSettingsFromSupabase(
  user: VerifiedSupabaseUser,
): Promise<UserSettingsRecord | null> {
  if (testAdapterOverride) {
    return testAdapterOverride.getSettings(user);
  }
  const records = await ensureUserSupabaseRecords(user);
  return records?.user_settings ?? null;
}

export async function getUserDashboardDataFromSupabase(
  user: VerifiedSupabaseUser,
): Promise<UserDashboardDataRecord | null> {
  if (testAdapterOverride) {
    return testAdapterOverride.getDashboardData(user);
  }
  const records = await ensureUserSupabaseRecords(user);
  return records?.user_dashboard_data ?? null;
}

export async function updateUserDashboardDataInSupabase(
  userId: string,
  patch: Partial<
    Pick<
      UserDashboardDataRecord,
      'workspace_title' | 'dashboard_note' | 'pinned_sections' | 'saved_items' | 'dashboard_state'
    >
  >,
): Promise<UserDashboardDataRecord | null> {
  if (testAdapterOverride) {
    return testAdapterOverride.updateDashboardData(userId, patch);
  }
  const admin = getAdminClient();
  if (!admin) return null;

  const updateBody: Record<string, unknown> = {};
  if (typeof patch.workspace_title === 'string') {
    const cleanTitle = patch.workspace_title.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!cleanTitle) {
      throw new Error('Workspace title cannot be empty.');
    }
    updateBody.workspace_title = cleanTitle;
  }
  if (typeof patch.dashboard_note === 'string') {
    updateBody.dashboard_note = patch.dashboard_note.slice(0, 4000);
  }
  if (patch.pinned_sections !== undefined) {
    updateBody.pinned_sections = sanitizePinnedSections(patch.pinned_sections);
  }
  if (patch.saved_items !== undefined) {
    updateBody.saved_items = sanitizeSavedItems(patch.saved_items);
  }
  if (
    patch.dashboard_state &&
    typeof patch.dashboard_state === 'object' &&
    !Array.isArray(patch.dashboard_state)
  ) {
    updateBody.dashboard_state = patch.dashboard_state;
  }

  const { data, error } = await admin
    .from('user_dashboard_data')
    .upsert({ user_id: userId, ...updateBody }, { onConflict: 'user_id' })
    .select('*')
    .single();
  if (error || !data) {
    throw new Error(error?.message || 'Unable to save dashboard data in Supabase.');
  }
  return mapDashboardRow(data as Record<string, unknown>, userId);
}

export async function deleteUserInSupabase(userId: string): Promise<void> {
  if (testAdapterOverride) {
    await testAdapterOverride.deleteUser(userId);
    return;
  }
  const admin = getAdminClient();
  if (!admin) return;
  await admin.auth.admin.deleteUser(userId).catch(() => {});
}
