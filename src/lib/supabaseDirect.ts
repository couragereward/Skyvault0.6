import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  AppSectionId,
  DashboardSavedItem,
  DrawerRecord,
  PlanRecord,
  ProfileRecord,
  ThemePreference,
  UserDashboardDataRecord,
  UserSettingsRecord,
  WorkspacePayload,
} from '../types/skyvault';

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

const DEFAULT_PINNED: AppSectionId[] = ['drawers', 'settings', 'plans'];

const DEFAULT_DRAWERS: DrawerRecord[] = [
  { slug: 'photos', label: 'Photos', sort_order: 1 },
  { slug: 'videos', label: 'Videos', sort_order: 2 },
  { slug: 'music', label: 'Music', sort_order: 3 },
  { slug: 'documents', label: 'Documents', sort_order: 4 },
  { slug: 'other', label: 'Other', sort_order: 5 },
];

const DEFAULT_PLANS: PlanRecord[] = [
  {
    id: 'free',
    tier_code: 'stone',
    name: 'Free',
    audience_label: 'For personal account workspaces & future drive organization',
    logo_path: '/brand/logo-stone.png',
    logo_alt: 'Sky Vault Stone Shield Logo — Free Tier',
    vault_quota_bytes: 0,
    max_cloud_accounts: 2,
    price_ngn_monthly: 0,
    price_ngn_annual: 0,
    billing_intervals: ['monthly', 'annual'],
    grace_period_days: 0,
    retention_days: 0,
    duplicate_copy_protection: false,
    lossless_dedup_tools: false,
    version_history_days: 0,
    enhanced_recovery: false,
    sort_order: 1,
  },
  {
    id: 'premium',
    tier_code: 'gold',
    name: 'Premium',
    audience_label: 'For daily lossless phone & workstation protection',
    logo_path: '/brand/logo-gold.png',
    logo_alt: 'Sky Vault Gold Shield Logo — Premium Tier',
    vault_quota_bytes: 100 * 1024 ** 3,
    max_cloud_accounts: 15,
    price_ngn_monthly: 4500,
    price_ngn_annual: 45000,
    billing_intervals: ['monthly', 'annual'],
    grace_period_days: 7,
    retention_days: 30,
    duplicate_copy_protection: true,
    lossless_dedup_tools: true,
    version_history_days: 30,
    enhanced_recovery: true,
    sort_order: 2,
  },
  {
    id: 'premium_plus',
    tier_code: 'diamond',
    name: 'Premium Plus',
    audience_label: 'For creators & multi-device archives',
    logo_path: '/brand/logo-diamond.png',
    logo_alt: 'Sky Vault Diamond Shield Logo — Premium Plus Tier',
    vault_quota_bytes: 500 * 1024 ** 3,
    max_cloud_accounts: 30,
    price_ngn_monthly: 12500,
    price_ngn_annual: 125000,
    billing_intervals: ['monthly', 'annual'],
    grace_period_days: 7,
    retention_days: 180,
    duplicate_copy_protection: true,
    lossless_dedup_tools: true,
    version_history_days: 180,
    enhanced_recovery: true,
    sort_order: 3,
  },
];

function formatDirectSupabaseError(
  error: { code?: string; message?: string } | null | undefined,
  fallback: string,
): string {
  if (!error) return fallback;
  const msg = String(error.message || fallback);
  if (
    error.code === 'PGRST205' ||
    msg.includes('Could not find the table') ||
    msg.toLowerCase().includes('does not exist')
  ) {
    return 'Supabase database tables are not initialized yet. Run supabase/migrations/202612110006_supabase_auth_profiles_dashboard.sql in your Supabase SQL Editor.';
  }
  return msg;
}

function sanitizeName(email: string, rawMeta?: Record<string, unknown>): string {
  const raw =
    (typeof rawMeta?.full_name === 'string' && rawMeta.full_name) ||
    (typeof rawMeta?.name === 'string' && rawMeta.name) ||
    email.split('@')[0] ||
    'Sky Vault User';
  const clean = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
  return clean.length >= 2 ? clean : 'Sky Vault User';
}

function sanitizeTheme(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

function sanitizePinned(value: unknown): AppSectionId[] {
  if (!Array.isArray(value)) return [...DEFAULT_PINNED];
  const out = new Set<AppSectionId>();
  for (const item of value) {
    if (typeof item === 'string' && VALID_SECTIONS.has(item as AppSectionId)) {
      out.add(item as AppSectionId);
    }
  }
  return Array.from(out);
}

function sanitizeItems(value: unknown): DashboardSavedItem[] {
  if (!Array.isArray(value)) return [];
  const clean: DashboardSavedItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 140) : '';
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

export async function ensureDirectUserRecords(client: SupabaseClient): Promise<{
  profile: ProfileRecord;
  user_settings: UserSettingsRecord;
  user_dashboard_data: UserDashboardDataRecord;
} | null> {
  const { data: userData, error: userErr } = await client.auth.getUser();
  if (userErr || !userData?.user?.id) {
    return null;
  }

  const user = userData.user;
  const email = (user.email || `${user.id}@users.skyvault.local`).trim().toLowerCase();
  const fallbackName = sanitizeName(email, user.user_metadata);
  const metaTheme = sanitizeTheme(user.user_metadata?.theme_preference);

  // 1. Ensure profile exists (strict RLS: user_id = auth.uid())
  const profRes = await client
    .from('profiles')
    .select('user_id,email,full_name,role,plan_id,theme_preference,vault_used_bytes')
    .eq('user_id', user.id)
    .maybeSingle();

  let profRow = profRes.data as Record<string, unknown> | null;
  if (!profRow) {
    const ins = await client
      .from('profiles')
      .upsert(
        {
          user_id: user.id,
          email,
          full_name: fallbackName,
          role: 'user',
          plan_id: 'free',
          theme_preference: metaTheme,
          vault_used_bytes: 0,
        },
        { onConflict: 'user_id' },
      )
      .select('user_id,email,full_name,role,plan_id,theme_preference,vault_used_bytes')
      .single();
    if (!ins.error && ins.data) {
      profRow = ins.data as Record<string, unknown>;
    }
  }

  // 2. Ensure user_settings exists
  const setRes = await client
    .from('user_settings')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  let setRow = setRes.data as Record<string, unknown> | null;
  if (!setRow) {
    const ins = await client
      .from('user_settings')
      .upsert(
        {
          user_id: user.id,
          theme_preference: metaTheme,
          default_section: 'dashboard',
          email_notifications: true,
          security_alerts: true,
          compact_mode: false,
          preferences: {},
        },
        { onConflict: 'user_id' },
      )
      .select('*')
      .single();
    if (!ins.error && ins.data) {
      setRow = ins.data as Record<string, unknown>;
    }
  }

  // 3. Ensure user_dashboard_data exists
  const dashRes = await client
    .from('user_dashboard_data')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  let dashRow = dashRes.data as Record<string, unknown> | null;
  if (!dashRow) {
    const ins = await client
      .from('user_dashboard_data')
      .upsert(
        {
          user_id: user.id,
          workspace_title: 'My Sky Vault',
          dashboard_note: '',
          pinned_sections: DEFAULT_PINNED,
          saved_items: [],
          dashboard_state: {},
        },
        { onConflict: 'user_id' },
      )
      .select('*')
      .single();
    if (!ins.error && ins.data) {
      dashRow = ins.data as Record<string, unknown>;
    }
  }

  const profile: ProfileRecord = {
    user_id: user.id,
    email: String(profRow?.email || email).toLowerCase(),
    full_name:
      typeof profRow?.full_name === 'string' && profRow.full_name.trim().length >= 2
        ? profRow.full_name.trim()
        : fallbackName,
    role: profRow?.role === 'admin' ? 'admin' : 'user',
    plan_id: typeof profRow?.plan_id === 'string' && profRow.plan_id ? profRow.plan_id : 'free',
    theme_preference: sanitizeTheme(profRow?.theme_preference ?? metaTheme),
    vault_used_bytes: Number(profRow?.vault_used_bytes || 0),
  };

  const rawDefaultSection = setRow?.default_section;
  const user_settings: UserSettingsRecord = {
    user_id: user.id,
    theme_preference: sanitizeTheme(setRow?.theme_preference ?? profile.theme_preference),
    default_section:
      typeof rawDefaultSection === 'string' && VALID_SECTIONS.has(rawDefaultSection as AppSectionId)
        ? (rawDefaultSection as AppSectionId)
        : 'dashboard',
    email_notifications: setRow?.email_notifications !== false,
    security_alerts: setRow?.security_alerts !== false,
    compact_mode: Boolean(setRow?.compact_mode),
    preferences:
      setRow?.preferences && typeof setRow.preferences === 'object' && !Array.isArray(setRow.preferences)
        ? (setRow.preferences as Record<string, unknown>)
        : {},
    updated_at: typeof setRow?.updated_at === 'string' ? setRow.updated_at : undefined,
  };

  const user_dashboard_data: UserDashboardDataRecord = {
    user_id: user.id,
    workspace_title:
      typeof dashRow?.workspace_title === 'string' && dashRow.workspace_title.trim()
        ? dashRow.workspace_title.trim().slice(0, 80)
        : 'My Sky Vault',
    dashboard_note:
      typeof dashRow?.dashboard_note === 'string' ? dashRow.dashboard_note.slice(0, 4000) : '',
    pinned_sections: sanitizePinned(dashRow?.pinned_sections),
    saved_items: sanitizeItems(dashRow?.saved_items),
    dashboard_state:
      dashRow?.dashboard_state &&
      typeof dashRow.dashboard_state === 'object' &&
      !Array.isArray(dashRow.dashboard_state)
        ? (dashRow.dashboard_state as Record<string, unknown>)
        : {},
    updated_at: typeof dashRow?.updated_at === 'string' ? dashRow.updated_at : undefined,
  };

  return { profile, user_settings, user_dashboard_data };
}

export async function fetchDirectWorkspacePayload(
  client: SupabaseClient,
): Promise<WorkspacePayload> {
  const records = await ensureDirectUserRecords(client);
  if (!records) {
    throw new Error('Authentication session required.');
  }

  const { profile, user_settings, user_dashboard_data } = records;
  const activePlan = DEFAULT_PLANS.find((p) => p.id === profile.plan_id) ?? DEFAULT_PLANS[0];
  const publicOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  return {
    mode: 'supabase',
    demo_notice: '',
    legacy_migration_notice: null,
    feature_flags: {
      skyvault_s3_configured: false,
      starter_storage_enabled: false,
      starter_s3_configured: false,
      starter_quota_bytes: 0,
      storage_integrations_enabled: false,
      payments_enabled: false,
    },
    profile,
    user_settings,
    user_dashboard_data,
    entitlements: {
      plan_id: activePlan.id,
      plan_name: activePlan.name,
      max_cloud_accounts: activePlan.max_cloud_accounts,
      connected_accounts_count: 0,
      remaining_account_slots: activePlan.max_cloud_accounts,
      limit_exceeded: false,
      excess_account_count: 0,
      vault_quota_bytes: activePlan.vault_quota_bytes,
      vault_used_bytes: profile.vault_used_bytes,
      vault_remaining_bytes: Math.max(0, activePlan.vault_quota_bytes - profile.vault_used_bytes),
      vault_usage_percent: 0,
      has_native_vault_access: activePlan.id !== 'free',
      subscription_status: activePlan.id === 'free' ? 'free' : 'active',
      over_vault_quota: false,
      renewal_date: null,
      grace_period_ends_at: null,
      retention_policy_summary:
        'Initial launch mode: personal account profiles and dashboard workspace active; external storage integrations coming soon.',
    },
    providers: [],
    plans: DEFAULT_PLANS,
    subscriptions: [],
    gateway_availability: {
      paystack_configured: false,
      paystack_mode: 'unconfigured',
      flutterwave_configured: false,
      public_app_url: publicOrigin,
    },
    cloud_accounts: [],
    native_storage: {
      total_quota_bytes: activePlan.vault_quota_bytes,
      used_bytes: 0,
      remaining_bytes: activePlan.vault_quota_bytes,
      usage_percent: 0,
      over_quota: false,
      subscription_status: activePlan.id === 'free' ? 'free' : 'active',
      grace_period_ends_at: null,
      folders: [],
      files: [],
      recent_activity: [],
    },
    drawers: DEFAULT_DRAWERS,
    files: [],
    backup_runs: [],
    backup_exclusions: [],
    recovery_jobs: [],
    audit_log: [],
    integrations: [
      {
        key: 'supabase_auth',
        name: 'Supabase Authentication & RLS',
        state: 'IMPLEMENTED',
        detail: 'Email/password accounts, persistent sessions, and per-user Postgres RLS.',
      },
      {
        key: 'external_storage',
        name: 'External Cloud Storage Integrations',
        state: 'PENDING',
        detail: 'Coming soon — external drive connections and uploads are temporarily disabled.',
      },
      {
        key: 'payments',
        name: 'Paystack & Flutterwave Billing',
        state: 'PENDING',
        detail: 'Payment activation pending.',
      },
    ],
  };
}

export async function updateDirectProfile(
  client: SupabaseClient,
  patch: { full_name?: string; theme_preference?: ThemePreference },
): Promise<ProfileRecord> {
  const { data: userData, error: userErr } = await client.auth.getUser();
  if (userErr || !userData?.user?.id) {
    throw new Error('Authentication required.');
  }
  const userId = userData.user.id;
  const updateBody: Record<string, unknown> = {};
  if (typeof patch.full_name === 'string') {
    const clean = patch.full_name.trim().replace(/\s+/g, ' ');
    if (clean.length < 2 || clean.length > 80) {
      throw new Error('Full name must be between 2 and 80 characters.');
    }
    updateBody.full_name = clean;
  }
  if (patch.theme_preference) {
    updateBody.theme_preference = sanitizeTheme(patch.theme_preference);
  }
  const { data, error } = await client
    .from('profiles')
    .update(updateBody)
    .eq('user_id', userId)
    .select('user_id,email,full_name,role,plan_id,theme_preference,vault_used_bytes')
    .single();
  if (error || !data) {
    throw new Error(formatDirectSupabaseError(error, 'Unable to update profile.'));
  }
  if (updateBody.theme_preference) {
    await client
      .from('user_settings')
      .update({ theme_preference: updateBody.theme_preference })
      .eq('user_id', userId);
  }
  return {
    user_id: String(data.user_id),
    email: String(data.email).toLowerCase(),
    full_name: String(data.full_name),
    role: data.role === 'admin' ? 'admin' : 'user',
    plan_id: String(data.plan_id || 'free'),
    theme_preference: sanitizeTheme(data.theme_preference),
    vault_used_bytes: Number(data.vault_used_bytes || 0),
  };
}

export async function updateDirectSettings(
  client: SupabaseClient,
  patch: Partial<
    Pick<
      UserSettingsRecord,
      'theme_preference' | 'default_section' | 'email_notifications' | 'security_alerts' | 'compact_mode' | 'preferences'
    >
  >,
): Promise<UserSettingsRecord> {
  const { data: userData, error: userErr } = await client.auth.getUser();
  if (userErr || !userData?.user?.id) {
    throw new Error('Authentication required.');
  }
  const userId = userData.user.id;
  const updateBody: Record<string, unknown> = { user_id: userId };
  if (patch.theme_preference) updateBody.theme_preference = sanitizeTheme(patch.theme_preference);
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
  if (patch.preferences && typeof patch.preferences === 'object') {
    updateBody.preferences = patch.preferences;
  }

  const { data, error } = await client
    .from('user_settings')
    .upsert(updateBody, { onConflict: 'user_id' })
    .select('*')
    .single();
  if (error || !data) {
    throw new Error(formatDirectSupabaseError(error, 'Unable to save settings.'));
  }
  if (updateBody.theme_preference) {
    await client
      .from('profiles')
      .update({ theme_preference: updateBody.theme_preference })
      .eq('user_id', userId);
  }
  return {
    user_id: userId,
    theme_preference: sanitizeTheme(data.theme_preference),
    default_section:
      typeof data.default_section === 'string' && VALID_SECTIONS.has(data.default_section as AppSectionId)
        ? (data.default_section as AppSectionId)
        : 'dashboard',
    email_notifications: data.email_notifications !== false,
    security_alerts: data.security_alerts !== false,
    compact_mode: Boolean(data.compact_mode),
    preferences:
      data.preferences && typeof data.preferences === 'object'
        ? (data.preferences as Record<string, unknown>)
        : {},
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : undefined,
  };
}

export async function updateDirectDashboardData(
  client: SupabaseClient,
  patch: Partial<
    Pick<
      UserDashboardDataRecord,
      'workspace_title' | 'dashboard_note' | 'pinned_sections' | 'saved_items' | 'dashboard_state'
    >
  >,
): Promise<UserDashboardDataRecord> {
  const { data: userData, error: userErr } = await client.auth.getUser();
  if (userErr || !userData?.user?.id) {
    throw new Error('Authentication required.');
  }
  const userId = userData.user.id;
  const updateBody: Record<string, unknown> = { user_id: userId };
  if (typeof patch.workspace_title === 'string') {
    const clean = patch.workspace_title.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!clean) throw new Error('Workspace title cannot be empty.');
    updateBody.workspace_title = clean;
  }
  if (typeof patch.dashboard_note === 'string') {
    updateBody.dashboard_note = patch.dashboard_note.slice(0, 4000);
  }
  if (patch.pinned_sections !== undefined) {
    updateBody.pinned_sections = sanitizePinned(patch.pinned_sections);
  }
  if (patch.saved_items !== undefined) {
    updateBody.saved_items = sanitizeItems(patch.saved_items);
  }
  if (patch.dashboard_state && typeof patch.dashboard_state === 'object') {
    updateBody.dashboard_state = patch.dashboard_state;
  }

  const { data, error } = await client
    .from('user_dashboard_data')
    .upsert(updateBody, { onConflict: 'user_id' })
    .select('*')
    .single();
  if (error || !data) {
    throw new Error(formatDirectSupabaseError(error, 'Unable to save dashboard data.'));
  }
  return {
    user_id: userId,
    workspace_title: String(data.workspace_title || 'My Sky Vault'),
    dashboard_note: String(data.dashboard_note || ''),
    pinned_sections: sanitizePinned(data.pinned_sections),
    saved_items: sanitizeItems(data.saved_items),
    dashboard_state:
      data.dashboard_state && typeof data.dashboard_state === 'object'
        ? (data.dashboard_state as Record<string, unknown>)
        : {},
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : undefined,
  };
}
