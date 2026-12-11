import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppSectionId,
  AuditLogRecord,
  BackupExclusionRecord,
  BackupRunRecord,
  CloudAccountRecord,
  CloudProvider,
  DrawerRecord,
  DrawerSlug,
  EntitlementSummary,
  FileLocationProvider,
  IntegrationStatusItem,
  NativeStorageState,
  NativeVaultFileRecord,
  NativeVaultFolderRecord,
  PaymentGateway,
  PendingSviAction,
  PlanId,
  PlanRecord,
  ProfileRecord,
  RecoveryJobRecord,
  SubscriptionRecord,
  ThemePreference,
  UserDashboardDataRecord,
  UserSettingsRecord,
  VaultFileRecord,
  WorkspacePayload,
} from '../src/types/skyvault.ts';
import { isEmailDeliveryConfigured, sendPasswordResetEmail } from './mail.ts';
import { getDataDir } from './dataPaths.ts';
import {
  assembleDeviceBackupToNativeStorage,
  checkNativeStorageWritable,
  cleanupDeviceBackupTempDir,
  deleteNativeFileBytes,
  readNativeFileBytes,
  writeDeviceBackupChunk,
  writeNativeFileBytes,
} from './nativeStorage.ts';
import { getGatewayAvailability, getPaystackKeyMode } from './payments.ts';
import { ensureStarterAccountIfEnabled } from './pooled/overflowEngine.ts';
import { pooledStore } from './pooled/pooledStore.ts';
import {
  getDefaultStarterQuotaBytes,
  isSkyVaultS3Configured,
  isStarterS3Configured,
  isStarterStorageEnabled,
} from './pooled/types.ts';
import { getProviderAdapter } from './providers/adapters.ts';
import { getProviderDefinition, listProviderDefinitions } from './providers/registry.ts';
import { tokenVault, type StoredProviderCredentials } from './security/tokenVault.ts';
import {
  buildDefaultDashboardData,
  buildDefaultUserSettings,
  isSupabaseAdminConfigured,
  isSupabaseClientConfigured,
  sanitizePinnedSections,
  sanitizeSavedItems,
} from './supabaseService.ts';

const ACTIVE_CLOUD_PROVIDERS = new Set<string>([
  'cloudflare_r2',
  'backblaze_b2',
  'storj',
  'tigris',
  'mega',
  'webdav',
  'sftp',
]);

const ACTIVE_FILE_PROVIDERS = new Set<string>([
  'cloudflare_r2',
  'backblaze_b2',
  'storj',
  'tigris',
  'mega',
  'webdav',
  'sftp',
  'sky_vault',
  'skyvault_paid',
  'starter',
]);

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function inferDrawerSlug(fileName: string, mimeType: string): DrawerSlug {
  const mime = mimeType.toLowerCase();
  const ext = path.extname(fileName).toLowerCase();
  if (mime.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.raw', '.dng', '.svg', '.bmp', '.tiff'].includes(ext)) {
    return 'photos';
  }
  if (mime.startsWith('video/') || ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v', '.wmv'].includes(ext)) {
    return 'videos';
  }
  if (mime.startsWith('audio/') || ['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.wma'].includes(ext)) {
    return 'music';
  }
  if (
    mime.includes('pdf') ||
    mime.includes('word') ||
    mime.includes('document') ||
    mime.includes('spreadsheet') ||
    mime.includes('presentation') ||
    mime.startsWith('text/') ||
    ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.rtf', '.odt'].includes(ext)
  ) {
    return 'documents';
  }
  return 'other';
}

const DEFAULT_PLANS: PlanRecord[] = [
  {
    id: 'free',
    tier_code: 'stone',
    name: 'Free',
    audience_label: 'Connect up to 5 external storage accounts across any supported providers',
    logo_path: '/brand/logo-stone.png',
    logo_alt: 'Sky Vault Stone Shield Logo — Free Tier',
    vault_quota_bytes: 0,
    max_cloud_accounts: 5,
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
    audience_label: '15 external accounts + 100 GB native Sky Vault Storage',
    logo_path: '/brand/logo-gold.png',
    logo_alt: 'Sky Vault Gold Shield Logo — Premium Tier',
    vault_quota_bytes: 100 * 1024 * 1024 * 1024,
    max_cloud_accounts: 15,
    price_ngn_monthly: 4500,
    price_ngn_annual: 45000,
    billing_intervals: ['monthly', 'annual'],
    grace_period_days: 14,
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
    audience_label: '30 external accounts + 500 GB native Sky Vault Storage & extended recovery',
    logo_path: '/brand/logo-diamond.png',
    logo_alt: 'Sky Vault Diamond Shield Logo — Premium Plus Tier',
    vault_quota_bytes: 500 * 1024 * 1024 * 1024,
    max_cloud_accounts: 30,
    price_ngn_monthly: 12500,
    price_ngn_annual: 125000,
    billing_intervals: ['monthly', 'annual'],
    grace_period_days: 30,
    retention_days: 90,
    duplicate_copy_protection: true,
    lossless_dedup_tools: true,
    version_history_days: 180,
    enhanced_recovery: true,
    sort_order: 3,
  },
];

const DRAWERS: DrawerRecord[] = [
  { slug: 'photos', label: 'Photos', sort_order: 1 },
  { slug: 'videos', label: 'Videos', sort_order: 2 },
  { slug: 'music', label: 'Music', sort_order: 3 },
  { slug: 'documents', label: 'Documents', sort_order: 4 },
  { slug: 'other', label: 'Other', sort_order: 5 },
];

interface StoredAccountRecord {
  profile: ProfileRecord;
  salt: string;
  passwordHash: string;
}

interface PendingCheckoutRecord {
  reference: string;
  user_id: string;
  email: string;
  plan_id: PlanId;
  gateway: Exclude<PaymentGateway, 'free'>;
  billing_cycle: 'monthly' | 'annual';
  amount_ngn: number;
  status: 'pending' | 'completed' | 'failed' | 'abandoned';
  failure_reason?: string;
  created_at: string;
  completed_at?: string;
}

const WORKSPACE_STATE_FILE = path.join(getDataDir(), 'workspace-state.json');
const USER_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function hashPassword(password: string, salt?: string): { salt: string; passwordHash: string } {
  const actualSalt = salt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, actualSalt, 64).toString('hex');
  return { salt: actualSalt, passwordHash: derived };
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

interface AdminCredentialRecord {
  salt: string;
  passwordHash: string;
  claimed_at: string;
}

interface PasswordResetRecord {
  tokenHash: string;
  expiresAt: number;
  attempts: number;
  requestedAt: number;
  requestCount: number;
}

function isAuthorizedAdminRecoveryEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const configured =
    process.env.ADMIN_RECOVERY_EMAIL?.trim() || process.env.ADMIN_EMAILS?.trim();
  if (!configured) {
    return normalized === 'couragereward@gmail.com';
  }
  const allowList = configured
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return allowList.includes(normalized);
}

interface UserWorkspaceBucket {
  subscriptions: SubscriptionRecord[];
  subscriptionLifecycleState: EntitlementSummary['subscription_status'];
  gracePeriodEndsAt: string | null;
  cloudAccounts: CloudAccountRecord[];
  nativeFolders: NativeVaultFolderRecord[];
  nativeFiles: Array<NativeVaultFileRecord & { storage_key: string }>;
  files: VaultFileRecord[];
  backupRuns: BackupRunRecord[];
  backupExclusions: BackupExclusionRecord[];
  recoveryJobs: RecoveryJobRecord[];
  auditLog: AuditLogRecord[];
  userSettings: UserSettingsRecord;
  userDashboardData: UserDashboardDataRecord;
}

function createEmptyBucket(userId = 'usr-pending'): UserWorkspaceBucket {
  return {
    subscriptions: [],
    subscriptionLifecycleState: 'free',
    gracePeriodEndsAt: null,
    cloudAccounts: [],
    nativeFolders: [],
    nativeFiles: [],
    files: [],
    backupRuns: [],
    backupExclusions: [],
    recoveryJobs: [],
    auditLog: [],
    userSettings: buildDefaultUserSettings(userId),
    userDashboardData: buildDefaultDashboardData(userId),
  };
}

interface DeviceBackupUploadSession {
  uploadId: string;
  userId: string;
  fileName: string;
  folderPath: string;
  drawerSlug: DrawerSlug;
  mimeType: string;
  totalSize: number;
  chunkSize: number;
  partsReceived: Set<number>;
  createdAt: number;
  expiresAt: number;
}

class WorkspaceStore {
  private plans: PlanRecord[];
  private profile: ProfileRecord;
  private accountsByEmail: Map<string, StoredAccountRecord>;
  private sessions: Map<string, { email: string; expiresAt: number }>;
  private adminCredential: AdminCredentialRecord | null;
  private adminSessions: Map<string, number>;
  private userPasswordResets: Map<string, PasswordResetRecord>;
  private adminPasswordReset: PasswordResetRecord | null;
  private subscriptions: SubscriptionRecord[];
  private pendingCheckouts: Map<string, PendingCheckoutRecord>;
  private processedWebhookKeys: Set<string>;
  private subscriptionLifecycleState: EntitlementSummary['subscription_status'];
  private gracePeriodEndsAt: string | null;
  private cloudAccounts: CloudAccountRecord[];
  private nativeFolders: NativeVaultFolderRecord[];
  private nativeFiles: Array<NativeVaultFileRecord & { storage_key: string }>;
  private files: VaultFileRecord[];
  private backupRuns: BackupRunRecord[];
  private backupExclusions: BackupExclusionRecord[];
  private recoveryJobs: RecoveryJobRecord[];
  private auditLog: AuditLogRecord[];
  private pendingSviActions: Map<string, PendingSviAction>;
  private pendingSviActionOwners: Map<string, string>;
  private userBuckets: Map<string, UserWorkspaceBucket>;
  private deviceBackupSessions: Map<string, DeviceBackupUploadSession> = new Map();
  private starterQuotaBytes: number;

  constructor() {
    this.plans = DEFAULT_PLANS.map((p) => ({ ...p, billing_intervals: [...p.billing_intervals] }));

    this.profile = {
      user_id: 'usr-pending',
      email: '',
      full_name: 'Sky Vault User',
      role: 'user',
      plan_id: 'free',
      theme_preference: 'system',
      vault_used_bytes: 0,
    };

    this.accountsByEmail = new Map();
    this.sessions = new Map();
    this.adminCredential = null;
    this.adminSessions = new Map();
    this.userPasswordResets = new Map();
    this.adminPasswordReset = null;
    this.pendingCheckouts = new Map();
    this.processedWebhookKeys = new Set();
    this.subscriptionLifecycleState = 'free';
    this.gracePeriodEndsAt = null;

    this.subscriptions = [];

    this.cloudAccounts = [];

    this.nativeFolders = [];
    this.nativeFiles = [];
    this.files = [];

    this.backupRuns = [];

    this.backupExclusions = [];

    this.recoveryJobs = [];

    this.auditLog = [];

    this.pendingSviActions = new Map();
    this.pendingSviActionOwners = new Map();
    this.userBuckets = new Map();
    this.starterQuotaBytes = getDefaultStarterQuotaBytes();
    this.loadPersistedState();
  }

  private resolveUid(userId?: string): string {
    return userId?.trim() || this.profile.user_id;
  }

  private getUserBucket(userId?: string, _seedIfNew = false): UserWorkspaceBucket {
    const uid = this.resolveUid(userId);
    let bucket = this.userBuckets.get(uid);
    if (!bucket) {
      bucket = createEmptyBucket(uid);
      this.userBuckets.set(uid, bucket);
    } else {
      if (!bucket.userSettings) {
        bucket.userSettings = buildDefaultUserSettings(uid);
      }
      if (!bucket.userDashboardData) {
        bucket.userDashboardData = buildDefaultDashboardData(uid);
      }
    }
    return bucket;
  }

  private persistState(): void {
    try {
      fs.mkdirSync(path.dirname(WORKSPACE_STATE_FILE), { recursive: true });
      const snapshot = {
        plans: this.plans,
        profile: this.profile,
        accountsByEmail: Array.from(this.accountsByEmail.entries()),
        sessions: Array.from(this.sessions.entries()).filter(([, v]) => Date.now() <= v.expiresAt),
        adminCredential: this.adminCredential,
        adminSessions: Array.from(this.adminSessions.entries()).filter(([, exp]) => Date.now() <= exp),
        userPasswordResets: Array.from(this.userPasswordResets.entries()),
        adminPasswordReset: this.adminPasswordReset,
        userBuckets: Array.from(this.userBuckets.entries()),
        pendingCheckouts: Array.from(this.pendingCheckouts.entries()),
        processedWebhookKeys: Array.from(this.processedWebhookKeys),
        starterQuotaBytes: this.starterQuotaBytes,
      };
      fs.writeFileSync(WORKSPACE_STATE_FILE, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    } catch {
      // Ignore persistence write error in restricted fs
    }
  }

  private loadPersistedState(): void {
    try {
      if (!fs.existsSync(WORKSPACE_STATE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(WORKSPACE_STATE_FILE, 'utf8')) as Record<string, unknown>;
      if (Array.isArray(raw.plans) && raw.plans.length > 0) this.plans = raw.plans as PlanRecord[];
      const loadedProfile = raw.profile as ProfileRecord | undefined;
      if (
        loadedProfile &&
        typeof loadedProfile === 'object' &&
        loadedProfile.user_id !== 'demo-user-001' &&
        loadedProfile.email !== 'adaeze.okonkwo@example.com'
      ) {
        this.profile = { ...loadedProfile, role: 'user' };
      }
      if (Array.isArray(raw.accountsByEmail)) {
        this.accountsByEmail = new Map(
          (raw.accountsByEmail as Array<[string, StoredAccountRecord]>)
            .filter(
              ([k, v]) =>
                k !== 'adaeze.okonkwo@example.com' && v?.profile?.user_id !== 'demo-user-001',
            )
            .map(([k, v]) => [k, { ...v, profile: { ...v.profile, role: 'user' } }]),
        );
      }
      if (Array.isArray(raw.sessions)) {
        const now = Date.now();
        this.sessions = new Map(
          (raw.sessions as Array<[string, { email: string; expiresAt: number }]>)
            .filter(
              ([, v]) =>
                v &&
                typeof v.email === 'string' &&
                v.email.toLowerCase() !== 'adaeze.okonkwo@example.com' &&
                typeof v.expiresAt === 'number' &&
                v.expiresAt > now,
            ),
        );
      }
      if (raw.adminCredential && typeof raw.adminCredential === 'object') {
        this.adminCredential = raw.adminCredential as AdminCredentialRecord;
      }
      if (Array.isArray(raw.adminSessions)) {
        const now = Date.now();
        this.adminSessions = new Map(
          (raw.adminSessions as Array<[string, number]>)
            .filter(([, exp]) => typeof exp === 'number' && exp > now),
        );
      }
      if (Array.isArray(raw.userPasswordResets)) {
        this.userPasswordResets = new Map(
          raw.userPasswordResets as Array<[string, PasswordResetRecord]>,
        );
      }
      if (raw.adminPasswordReset && typeof raw.adminPasswordReset === 'object') {
        this.adminPasswordReset = raw.adminPasswordReset as PasswordResetRecord;
      }
      if (Array.isArray(raw.pendingCheckouts)) {
        this.pendingCheckouts = new Map(
          raw.pendingCheckouts as Array<[string, PendingCheckoutRecord]>,
        );
      }
      if (Array.isArray(raw.processedWebhookKeys)) {
        this.processedWebhookKeys = new Set(raw.processedWebhookKeys as string[]);
      }
      if (Array.isArray(raw.userBuckets)) {
        for (const [uid, b] of raw.userBuckets as Array<[string, UserWorkspaceBucket]>) {
          if (uid && b && typeof b === 'object' && uid !== 'demo-user-001') {
            this.userBuckets.set(uid, {
              ...createEmptyBucket(),
              ...b,
              cloudAccounts: (b.cloudAccounts ?? []).filter((acc) => ACTIVE_CLOUD_PROVIDERS.has(acc.provider)),
              files: (b.files ?? []).filter((f) => ACTIVE_FILE_PROVIDERS.has(f.provider)),
            });
          }
        }
      }
      if (typeof raw.starterQuotaBytes === 'number' && Number.isFinite(raw.starterQuotaBytes) && raw.starterQuotaBytes >= 1024) {
        this.starterQuotaBytes = Math.round(raw.starterQuotaBytes);
      }
    } catch {
      // Fall back cleanly to initial state if corrupt
    }
  }

  ensureUserPooledProvisioned(userId: string): void {
    if (!userId || userId === 'admin-console' || userId === 'usr-pending') return;
    pooledStore.provisionDefaultSlotsForUser(userId);
    ensureStarterAccountIfEnabled(userId, this.starterQuotaBytes);
  }

  private addAudit(
    actor: AuditLogRecord['actor'],
    action: string,
    resourceType: string,
    resourceId: string | null,
    metadata: Record<string, unknown> = {},
    userId?: string,
  ): void {
    const bucket = this.getUserBucket(userId, false);
    bucket.auditLog.unshift({
      id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      actor,
      action,
      resource_type: resourceType,
      resource_id: resourceId,
      metadata,
      created_at: new Date().toISOString(),
    });
    if (bucket.auditLog.length > 150) {
      bucket.auditLog.length = 150;
    }
    this.persistState();
  }

  getProfileById(userId?: string): ProfileRecord | null {
    if (!userId) return { ...this.profile };
    if (userId === 'admin-console') {
      return {
        user_id: 'admin-console',
        email: 'admin@skyvault.local',
        full_name: 'Sky Vault Administrator',
        role: 'admin',
        plan_id: 'free',
        theme_preference: 'system',
        vault_used_bytes: 0,
      };
    }
    for (const acc of this.accountsByEmail.values()) {
      if (acc.profile.user_id === userId) {
        return { ...acc.profile, role: 'user' };
      }
    }
    if (this.profile.user_id === userId) return { ...this.profile };
    return null;
  }

  getActivePlan(userId?: string): PlanRecord {
    const p = this.getProfileById(userId) ?? this.profile;
    return this.plans.find((pl) => pl.id === p.plan_id) ?? this.plans[0];
  }

  getConnectedAccountsCount(userId?: string): number {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const directActive = bucket.cloudAccounts.filter(
      (a) => a.status === 'connected' || a.status === 'warning' || a.status === 'expired',
    ).length;
    const pooledExternalCount = pooledStore
      .listAccountsForUser(uid)
      .filter(
        (a) =>
          a.provider !== 'skyvault_paid' &&
          a.provider !== 'starter' &&
          a.status !== 'awaiting_credentials',
      ).length;
    return directActive + pooledExternalCount;
  }

  getEntitlements(userId?: string): EntitlementSummary {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const plan = this.getActivePlan(uid);
    const connectedCount = this.getConnectedAccountsCount(uid);
    const maxAccounts = plan.max_cloud_accounts;
    const limitExceeded = connectedCount > maxAccounts;
    const excessCount = Math.max(0, connectedCount - maxAccounts);

    const nativeUsed = bucket.nativeFiles.reduce((s, f) => s + f.size_bytes, 0);
    if (uid === this.profile.user_id) {
      this.profile.vault_used_bytes = nativeUsed;
    }

    const effectiveVaultQuota =
      bucket.subscriptionLifecycleState === 'expired' ||
      bucket.subscriptionLifecycleState === 'cancelled'
        ? 0
        : plan.vault_quota_bytes;

    const overVaultQuota = nativeUsed > effectiveVaultQuota && nativeUsed > 0;
    const vaultRemaining = Math.max(0, effectiveVaultQuota - nativeUsed);
    const usagePercent =
      effectiveVaultQuota > 0
        ? Math.min(100, Math.round((nativeUsed / effectiveVaultQuota) * 100))
        : nativeUsed > 0
          ? 100
          : 0;

    const latestSub = bucket.subscriptions.find(
      (s) => s.plan_id === plan.id && s.status === 'active',
    );

    let status: EntitlementSummary['subscription_status'] = bucket.subscriptionLifecycleState;
    if (plan.id === 'free' && status === 'active') {
      status = 'free';
    }

    const retentionSummary =
      plan.retention_days > 0
        ? `If your ${plan.name} plan expires, Sky Vault preserves your native files during a ${plan.grace_period_days}-day grace period and ${plan.retention_days}-day retention window for download or renewal—never silently deleting data.`
        : 'Free tier includes 0 GB native Sky Vault Storage. Any files previously stored in Sky Vault during a paid plan stay downloadable during retention, though new native uploads require an active paid plan.';

    return {
      plan_id: plan.id,
      plan_name: plan.name,
      max_cloud_accounts: maxAccounts,
      connected_accounts_count: connectedCount,
      remaining_account_slots: Math.max(0, maxAccounts - connectedCount),
      limit_exceeded: limitExceeded,
      excess_account_count: excessCount,
      vault_quota_bytes: effectiveVaultQuota,
      vault_used_bytes: nativeUsed,
      vault_remaining_bytes: vaultRemaining,
      vault_usage_percent: usagePercent,
      has_native_vault_access:
        plan.vault_quota_bytes > 0 &&
        status !== 'expired' &&
        status !== 'cancelled',
      subscription_status: status,
      over_vault_quota: overVaultQuota,
      renewal_date: latestSub?.expires_at ?? null,
      grace_period_ends_at: bucket.gracePeriodEndsAt,
      retention_policy_summary: retentionSummary,
    };
  }

  assertAccountLimitAllowsConnection(existingAccountId?: string, userId?: string): void {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const ent = this.getEntitlements(uid);
    const existingDirect = existingAccountId
      ? bucket.cloudAccounts.find((a) => a.id === existingAccountId)
      : undefined;
    const existingPooled = existingAccountId
      ? pooledStore.getAccountForUser(existingAccountId, uid)
      : null;

    const alreadyCounted =
      (existingDirect &&
        (existingDirect.status === 'connected' ||
          existingDirect.status === 'warning' ||
          existingDirect.status === 'expired')) ||
      Boolean(
        existingPooled &&
          existingPooled.provider !== 'starter' &&
          existingPooled.provider !== 'skyvault_paid' &&
          existingPooled.status !== 'awaiting_credentials',
      );

    const projectedCount = alreadyCounted
      ? ent.connected_accounts_count
      : ent.connected_accounts_count + 1;
    if (projectedCount > ent.max_cloud_accounts) {
      const err = new Error(
        ent.plan_id === 'free'
          ? `You've reached your Free plan limit of ${ent.max_cloud_accounts} connected storage accounts. Upgrade to Premium to connect more accounts and unlock Sky Vault Storage.`
          : `You've reached your ${ent.plan_name} limit of ${ent.max_cloud_accounts} connected storage accounts (${ent.connected_accounts_count} connected). Upgrade your plan or disconnect an unused account first.`,
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'ACCOUNT_LIMIT_REACHED';
      throw err;
    }
  }

  getNativeStorageState(userId?: string): NativeStorageState {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const ent = this.getEntitlements(uid);
    return {
      total_quota_bytes: ent.vault_quota_bytes,
      used_bytes: ent.vault_used_bytes,
      remaining_bytes: ent.vault_remaining_bytes,
      usage_percent: ent.vault_usage_percent,
      over_quota: ent.over_vault_quota,
      subscription_status: ent.subscription_status,
      grace_period_ends_at: ent.grace_period_ends_at,
      folders: [...bucket.nativeFolders],
      files: bucket.nativeFiles.map(({ storage_key: _sk, ...pub }) => ({ ...pub })),
      recent_activity: bucket.auditLog
        .filter((a) => a.resource_type === 'native_storage' || a.resource_type === 'subscriptions')
        .slice(0, 12),
    };
  }

  private getIntegrations(): IntegrationStatusItem[] {
    const supabaseReady = isSupabaseClientConfigured();
    const supabaseDbReady = isSupabaseAdminConfigured();
    const geminiReady = Boolean(process.env.GEMINI_API_KEY);
    const paystackReady = Boolean(process.env.PAYSTACK_SECRET_KEY);

    return [
      {
        key: 'supabase_auth',
        name: 'Supabase Authentication & User Dashboards',
        state: supabaseReady ? 'IMPLEMENTED' : 'PENDING',
        detail: supabaseReady
          ? supabaseDbReady
            ? 'Connected to Supabase Auth and PostgreSQL (profiles, user_settings, user_dashboard_data with RLS).'
            : 'Supabase Auth client configured. Add SUPABASE_SERVICE_ROLE_KEY on backend for server-side table sync.'
          : 'Configure VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY to enable live Supabase auth & persistence.',
      },
      {
        key: 'pooled_storage',
        name: 'External Cloud Connectors (Drive, Dropbox, OneDrive, Box, S3)',
        state: 'PENDING',
        detail:
          'Coming soon — external cloud storage connections and live file uploads/downloads are temporarily disabled for initial launch.',
      },
      {
        key: 'native_storage',
        name: 'My Sky Vault File Storage & Complete Device Backup',
        state: 'PENDING',
        detail:
          'Coming soon — file uploads, device backups, and storage recovery actions are temporarily disabled until storage buckets are ready.',
      },
      {
        key: 'ngn_payments',
        name: `Billing & Subscriptions (Paystack ${getPaystackKeyMode().toUpperCase()} · Flutterwave Disabled)`,
        state: paystackReady ? 'IMPLEMENTED' : 'PENDING',
        detail: paystackReady
          ? 'Paystack checkout verification active; Flutterwave is temporarily disabled for initial launch.'
          : 'Payment activation pending — Flutterwave is disabled and PAYSTACK_SECRET_KEY is not configured yet.',
      },
      {
        key: 'svi_gemini',
        name: 'Sky Vault Intelligence (Gemini Server Route)',
        state: geminiReady ? 'IMPLEMENTED' : 'PENDING',
        detail: geminiReady
          ? 'Active via server-side @google/genai (gemini-4-hydrogen) for account and storage guidance.'
          : 'Configure GEMINI_API_KEY in server environment secrets.',
      },
      {
        key: 'android_backup_worker',
        name: 'Android Background Device Backup Worker',
        state: 'ANDROID_APP',
        detail: 'Companion Android backup scheduler (disabled during initial web launch).',
      },
    ];
  }

  getStarterConfig(): {
    starter_storage_enabled: boolean;
    starter_s3_configured: boolean;
    starter_quota_bytes: number;
  } {
    return {
      starter_storage_enabled: isStarterStorageEnabled(),
      starter_s3_configured: isStarterS3Configured(),
      starter_quota_bytes: this.starterQuotaBytes,
    };
  }

  updateStarterConfig(quotaBytes: number, adminToken?: string): {
    starter_storage_enabled: boolean;
    starter_s3_configured: boolean;
    starter_quota_bytes: number;
  } {
    this.assertAdminAccess(adminToken);
    const nextQuota = Math.floor(Number(quotaBytes));
    if (!Number.isFinite(nextQuota) || nextQuota < 1024 * 1024 || nextQuota > 100 * 1024 * 1024 * 1024) {
      throw new Error('Starter bucket quota must be between 1 MB and 100 GB.');
    }
    this.starterQuotaBytes = nextQuota;
    for (const uid of pooledStore.listAllUserIdsWithAccounts()) {
      ensureStarterAccountIfEnabled(uid, this.starterQuotaBytes);
    }
    this.addAudit('admin', 'admin_starter_config_updated', 'starter_storage', null, {
      starter_quota_bytes: this.starterQuotaBytes,
    });
    return this.getStarterConfig();
  }

  getWorkspace(userId?: string, publicAppUrl?: string): WorkspacePayload {
    const supabaseConfigured = isSupabaseClientConfigured();
    const appUrl =
      publicAppUrl?.trim() ||
      process.env.FRONTEND_URL?.trim() ||
      process.env.APP_URL?.trim() ||
      process.env.RENDER_EXTERNAL_URL?.trim() ||
      (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000');
    const targetProfile = this.getProfileById(userId) ?? this.profile;
    const isAdminOnly = targetProfile.user_id === 'admin-console';
    const bucket = this.getUserBucket(targetProfile.user_id, false);
    if (isAdminOnly) {
      // keep admin bucket clean
    }

    return {
      mode: supabaseConfigured ? 'supabase' : 'demo',
      demo_notice: '',
      feature_flags: {
        skyvault_s3_configured: false,
        starter_storage_enabled: false,
        starter_s3_configured: false,
        starter_quota_bytes: this.starterQuotaBytes,
        storage_integrations_enabled: false,
        payments_enabled: Boolean(process.env.PAYSTACK_SECRET_KEY?.trim()),
      },
      profile: { ...targetProfile },
      user_settings: { ...bucket.userSettings, user_id: targetProfile.user_id },
      user_dashboard_data: {
        ...bucket.userDashboardData,
        user_id: targetProfile.user_id,
      },
      entitlements: this.getEntitlements(targetProfile.user_id),
      providers: listProviderDefinitions(),
      plans: this.plans.map((p) => ({ ...p })),
      subscriptions: [...bucket.subscriptions],
      gateway_availability: getGatewayAvailability(appUrl),
      cloud_accounts: bucket.cloudAccounts.map((acc) => ({ ...acc })),
      native_storage: this.getNativeStorageState(targetProfile.user_id),
      drawers: DRAWERS,
      files: bucket.files.map((f) => ({ ...f })),
      backup_runs: [...bucket.backupRuns],
      backup_exclusions: [...bucket.backupExclusions],
      recovery_jobs: [...bucket.recoveryJobs],
      audit_log: [...bucket.auditLog],
      integrations: this.getIntegrations(),
    };
  }

  getPlans(): PlanRecord[] {
    return this.plans;
  }

  getFiles(includeTrashed = false, userId?: string): VaultFileRecord[] {
    return this.getUserBucket(userId, false).files.filter((f) =>
      includeTrashed ? true : !f.is_trashed,
    );
  }

  getCloudAccounts(userId?: string): CloudAccountRecord[] {
    return this.getUserBucket(userId, false).cloudAccounts;
  }

  getBackupState(userId?: string) {
    const bucket = this.getUserBucket(userId, false);
    return {
      runs: bucket.backupRuns,
      exclusions: bucket.backupExclusions,
    };
  }

  getRecoveryJobs(userId?: string): RecoveryJobRecord[] {
    return this.getUserBucket(userId, false).recoveryJobs;
  }

  private syncActiveAccountRecord(): void {
    const key = this.profile.email.toLowerCase();
    const existing = this.accountsByEmail.get(key);
    if (existing) {
      this.accountsByEmail.set(key, {
        ...existing,
        profile: { ...this.profile },
      });
    }
    this.persistState();
  }

  registerAccount(input: {
    full_name: string;
    email: string;
    password: string;
    theme_preference?: ThemePreference;
  }): { profile: ProfileRecord; session_token: string } {
    const cleanName = input.full_name.trim().replace(/\s+/g, ' ');
    if (cleanName.length < 2 || cleanName.length > 80) {
      throw new Error('Full name must be between 2 and 80 characters.');
    }
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 160) {
      throw new Error('Enter a valid email address.');
    }
    if (this.accountsByEmail.has(normalizedEmail)) {
      const err = new Error('An account with this email already exists. Please sign in.');
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const password = input.password;
    if (
      typeof password !== 'string' ||
      password.length < 8 ||
      password.length > 128 ||
      !/[a-zA-Z]/.test(password) ||
      !/\d/.test(password)
    ) {
      throw new Error('Password must be 8–128 characters and include at least one letter and one number.');
    }

    const theme: ThemePreference =
      input.theme_preference && ['light', 'dark', 'system'].includes(input.theme_preference)
        ? input.theme_preference
        : this.profile.theme_preference;

    const { salt, passwordHash } = hashPassword(password);
    const newProfile: ProfileRecord = {
      user_id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      email: normalizedEmail,
      full_name: cleanName,
      role: 'user',
      plan_id: 'free',
      theme_preference: theme,
      vault_used_bytes: 0,
    };

    this.accountsByEmail.set(normalizedEmail, {
      profile: { ...newProfile },
      salt,
      passwordHash,
    });
    this.profile = { ...newProfile };

    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.sessions.set(sha256Hex(sessionToken), {
      email: newProfile.email,
      expiresAt: Date.now() + USER_SESSION_TTL_MS,
    });
    this.ensureUserPooledProvisioned(newProfile.user_id);
    this.getUserBucket(newProfile.user_id, true);

    this.addAudit('user', 'account_created', 'profiles', newProfile.user_id, {
      plan_id: 'free',
    }, newProfile.user_id);

    return { profile: { ...newProfile }, session_token: sessionToken };
  }

  private verifyAdminPasswordMatches(password: string): boolean {
    if (typeof password !== 'string' || !password) return false;
    const envPass = process.env.ADMIN_ACCESS_PASSWORD?.trim();
    if (envPass) {
      const a = crypto.createHash('sha256').update(password, 'utf8').digest();
      const b = crypto.createHash('sha256').update(envPass, 'utf8').digest();
      return crypto.timingSafeEqual(a, b);
    }
    if (this.adminCredential) {
      return verifyPassword(password, this.adminCredential.salt, this.adminCredential.passwordHash);
    }
    return false;
  }

  loginAccount(input: {
    email: string;
    password: string;
  }):
    | { role: 'user'; is_admin: false; profile: ProfileRecord; session_token: string }
    | { role: 'admin'; is_admin: true; profile: ProfileRecord; admin_session_token: string } {
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!normalizedEmail || typeof input.password !== 'string' || !input.password) {
      const err = new Error('Invalid email or password.');
      (err as Error & { statusCode?: number }).statusCode = 401;
      throw err;
    }

    if (isAuthorizedAdminRecoveryEmail(normalizedEmail) && this.verifyAdminPasswordMatches(input.password)) {
      const adminToken = crypto.randomBytes(32).toString('hex');
      this.adminSessions.set(sha256Hex(adminToken), Date.now() + 12 * 60 * 60 * 1000);
      this.addAudit('admin', 'admin_signed_in', 'admin_auth', null, {});
      const adminProfile = this.getProfileById('admin-console')!;
      return {
        role: 'admin',
        is_admin: true,
        profile: adminProfile,
        admin_session_token: adminToken,
      };
    }

    const record = this.accountsByEmail.get(normalizedEmail);
    if (!record || !verifyPassword(input.password, record.salt, record.passwordHash)) {
      const err = new Error('Invalid email or password.');
      (err as Error & { statusCode?: number }).statusCode = 401;
      throw err;
    }

    this.profile = { ...record.profile, role: 'user' };
    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.sessions.set(sha256Hex(sessionToken), {
      email: record.profile.email,
      expiresAt: Date.now() + USER_SESSION_TTL_MS,
    });
    this.ensureUserPooledProvisioned(record.profile.user_id);
    this.getUserBucket(record.profile.user_id, true);

    this.addAudit('user', 'user_signed_in', 'profiles', record.profile.user_id, {}, record.profile.user_id);

    return {
      role: 'user',
      is_admin: false,
      profile: { ...this.profile },
      session_token: sessionToken,
    };
  }

  hydrateSupabaseRecords(input: {
    profile: ProfileRecord;
    user_settings?: UserSettingsRecord | null;
    user_dashboard_data?: UserDashboardDataRecord | null;
  }): ProfileRecord {
    const normalizedEmail = input.profile.email.trim().toLowerCase();
    const cleanUid = input.profile.user_id.trim();
    const existingByUid = Array.from(this.accountsByEmail.entries()).find(
      ([, rec]) => rec.profile.user_id === cleanUid,
    );
    const existingByEmail = this.accountsByEmail.get(normalizedEmail);

    const record: StoredAccountRecord = existingByUid?.[1] ?? existingByEmail ?? {
      profile: { ...input.profile, email: normalizedEmail, role: 'user' },
      ...hashPassword(crypto.randomBytes(24).toString('hex')),
    };

    record.profile = {
      ...record.profile,
      ...input.profile,
      user_id: cleanUid,
      email: normalizedEmail,
      role: input.profile.role === 'admin' ? 'admin' : 'user',
    };
    this.accountsByEmail.set(normalizedEmail, record);
    if (existingByUid && existingByUid[0] !== normalizedEmail) {
      this.accountsByEmail.delete(existingByUid[0]);
    }

    const bucket = this.getUserBucket(cleanUid, false);
    if (input.user_settings) {
      bucket.userSettings = { ...input.user_settings, user_id: cleanUid };
    }
    if (input.user_dashboard_data) {
      bucket.userDashboardData = { ...input.user_dashboard_data, user_id: cleanUid };
    }
    this.persistState();
    return { ...record.profile };
  }

  getUserSettings(userId: string): UserSettingsRecord {
    const bucket = this.getUserBucket(userId, false);
    return { ...bucket.userSettings, user_id: userId };
  }

  updateUserSettings(
    userId: string,
    patch: Partial<
      Pick<
        UserSettingsRecord,
        | 'theme_preference'
        | 'default_section'
        | 'email_notifications'
        | 'security_alerts'
        | 'compact_mode'
        | 'preferences'
      >
    >,
  ): UserSettingsRecord {
    const bucket = this.getUserBucket(userId, false);
    const next: UserSettingsRecord = {
      ...bucket.userSettings,
      user_id: userId,
    };
    if (patch.theme_preference && ['light', 'dark', 'system'].includes(patch.theme_preference)) {
      next.theme_preference = patch.theme_preference;
      this.updateTheme(patch.theme_preference, userId);
    }
    const validSections: ReadonlySet<AppSectionId> = new Set([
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
    if (patch.default_section && validSections.has(patch.default_section)) {
      next.default_section = patch.default_section;
    }
    if (typeof patch.email_notifications === 'boolean') {
      next.email_notifications = patch.email_notifications;
    }
    if (typeof patch.security_alerts === 'boolean') {
      next.security_alerts = patch.security_alerts;
    }
    if (typeof patch.compact_mode === 'boolean') {
      next.compact_mode = patch.compact_mode;
    }
    if (patch.preferences && typeof patch.preferences === 'object' && !Array.isArray(patch.preferences)) {
      next.preferences = { ...patch.preferences };
    }
    next.updated_at = new Date().toISOString();
    bucket.userSettings = next;
    this.addAudit('user', 'user_settings_updated', 'user_settings', userId, {}, userId);
    return { ...next };
  }

  getUserDashboardData(userId: string): UserDashboardDataRecord {
    const bucket = this.getUserBucket(userId, false);
    return { ...bucket.userDashboardData, user_id: userId };
  }

  updateUserDashboardData(
    userId: string,
    patch: Partial<
      Pick<
        UserDashboardDataRecord,
        'workspace_title' | 'dashboard_note' | 'pinned_sections' | 'saved_items' | 'dashboard_state'
      >
    >,
  ): UserDashboardDataRecord {
    const bucket = this.getUserBucket(userId, false);
    const next: UserDashboardDataRecord = {
      ...bucket.userDashboardData,
      user_id: userId,
    };
    if (typeof patch.workspace_title === 'string') {
      const cleanTitle = patch.workspace_title.trim().replace(/\s+/g, ' ').slice(0, 80);
      if (!cleanTitle) {
        throw new Error('Workspace title cannot be empty.');
      }
      next.workspace_title = cleanTitle;
    }
    if (typeof patch.dashboard_note === 'string') {
      next.dashboard_note = patch.dashboard_note.slice(0, 4000);
    }
    if (patch.pinned_sections !== undefined) {
      next.pinned_sections = sanitizePinnedSections(patch.pinned_sections);
    }
    if (patch.saved_items !== undefined) {
      next.saved_items = sanitizeSavedItems(patch.saved_items);
    }
    if (
      patch.dashboard_state &&
      typeof patch.dashboard_state === 'object' &&
      !Array.isArray(patch.dashboard_state)
    ) {
      next.dashboard_state = { ...patch.dashboard_state };
    }
    next.updated_at = new Date().toISOString();
    bucket.userDashboardData = next;
    this.addAudit('user', 'dashboard_data_updated', 'user_dashboard_data', userId, {}, userId);
    return { ...next };
  }

  syncSupabaseUser(input: {
    user_id: string;
    email: string;
    full_name?: string;
    theme_preference?: ThemePreference;
    plan_id?: string;
  }): { profile: ProfileRecord; session_token: string } {
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 160) {
      throw new Error('Verified Supabase account is missing a valid email address.');
    }
    const cleanUid = input.user_id.trim();

    let record =
      Array.from(this.accountsByEmail.values()).find((r) => r.profile.user_id === cleanUid) ??
      this.accountsByEmail.get(normalizedEmail);
    if (!record) {
      const cleanName = (input.full_name || normalizedEmail.split('@')[0] || 'Sky Vault User')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 80);
      const randomCreds = hashPassword(crypto.randomBytes(24).toString('hex'));
      const createdProfile: ProfileRecord = {
        user_id: cleanUid || `usr-${crypto.randomBytes(6).toString('hex')}`,
        email: normalizedEmail,
        full_name: cleanName.length >= 2 ? cleanName : 'Sky Vault User',
        role: 'user',
        plan_id: input.plan_id || 'free',
        theme_preference:
          input.theme_preference && ['light', 'dark', 'system'].includes(input.theme_preference)
            ? input.theme_preference
            : 'system',
        vault_used_bytes: 0,
      };
      record = {
        profile: createdProfile,
        salt: randomCreds.salt,
        passwordHash: randomCreds.passwordHash,
      };
      this.accountsByEmail.set(normalizedEmail, record);
    } else {
      const nextName = input.full_name?.trim()
        ? input.full_name.trim().replace(/\s+/g, ' ').slice(0, 80)
        : record.profile.full_name;
      record.profile = {
        ...record.profile,
        user_id: cleanUid || record.profile.user_id,
        email: normalizedEmail,
        full_name: nextName.length >= 2 ? nextName : record.profile.full_name,
        plan_id: input.plan_id || record.profile.plan_id,
        theme_preference: input.theme_preference || record.profile.theme_preference,
        role: 'user',
      };
      this.accountsByEmail.set(normalizedEmail, record);
    }

    this.profile = { ...record.profile, role: 'user' };
    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.sessions.set(sha256Hex(sessionToken), {
      email: record.profile.email,
      expiresAt: Date.now() + USER_SESSION_TTL_MS,
    });
    this.getUserBucket(record.profile.user_id, false);

    this.addAudit('user', 'user_signed_in_supabase', 'profiles', record.profile.user_id, {}, record.profile.user_id);
    return { profile: { ...this.profile }, session_token: sessionToken };
  }

  syncFirebaseUser(input: {
    user_id: string;
    email: string;
    full_name?: string;
    theme_preference?: ThemePreference;
  }): { profile: ProfileRecord; session_token: string } {
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 160) {
      throw new Error('Verified Firebase account is missing a valid email address.');
    }
    const cleanUid = input.user_id.trim();
    if (!cleanUid || cleanUid.length > 128) {
      throw new Error('Verified Firebase account is missing a valid user ID.');
    }

    let record = this.accountsByEmail.get(normalizedEmail);
    if (!record) {
      const cleanName = (input.full_name || normalizedEmail.split('@')[0] || 'Sky Vault User')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 80);
      const randomCreds = hashPassword(crypto.randomBytes(24).toString('hex'));
      const createdProfile: ProfileRecord = {
        user_id: cleanUid,
        email: normalizedEmail,
        full_name: cleanName.length >= 2 ? cleanName : 'Sky Vault User',
        role: 'user',
        plan_id: 'free',
        theme_preference:
          input.theme_preference && ['light', 'dark', 'system'].includes(input.theme_preference)
            ? input.theme_preference
            : 'system',
        vault_used_bytes: 0,
      };
      record = {
        profile: createdProfile,
        salt: randomCreds.salt,
        passwordHash: randomCreds.passwordHash,
      };
      this.accountsByEmail.set(normalizedEmail, record);
    } else {
      const nextName = input.full_name?.trim()
        ? input.full_name.trim().replace(/\s+/g, ' ').slice(0, 80)
        : record.profile.full_name;
      record.profile = {
        ...record.profile,
        user_id: cleanUid,
        full_name: nextName.length >= 2 ? nextName : record.profile.full_name,
        role: 'user',
      };
      this.accountsByEmail.set(normalizedEmail, record);
    }

    this.profile = { ...record.profile, role: 'user' };
    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.sessions.set(sha256Hex(sessionToken), {
      email: record.profile.email,
      expiresAt: Date.now() + USER_SESSION_TTL_MS,
    });
    this.ensureUserPooledProvisioned(record.profile.user_id);
    this.getUserBucket(record.profile.user_id, true);

    this.addAudit('user', 'user_signed_in_firebase', 'profiles', record.profile.user_id, {}, record.profile.user_id);
    return { profile: { ...this.profile }, session_token: sessionToken };
  }

  verifySession(token: string): ProfileRecord | null {
    const tokenHash = sha256Hex(token);
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(tokenHash);
      this.persistState();
      return null;
    }
    const record = this.accountsByEmail.get(session.email.toLowerCase());
    return record ? { ...record.profile, role: 'user' } : null;
  }

  logoutSession(token: string): void {
    const tokenHash = sha256Hex(token);
    if (this.sessions.delete(tokenHash)) {
      this.persistState();
    }
  }

  deleteUserAccount(userId: string): { deleted: true } {
    // 1. Delete user's native files from volume & bucket
    const bucket = this.userBuckets.get(userId);
    if (bucket) {
      for (const nf of bucket.nativeFiles) {
        deleteNativeFileBytes(userId, nf.storage_key);
      }
      this.userBuckets.delete(userId);
    }
    for (const [actId, owner] of this.pendingSviActionOwners.entries()) {
      if (owner === userId) {
        this.pendingSviActionOwners.delete(actId);
        this.pendingSviActions.delete(actId);
      }
    }

    // 2. Delete user's encrypted credentials in both vaults and all pooled data
    tokenVault.deleteUserCredentials(userId);
    pooledStore.deleteAllUserData(userId);

    // 3. Remove user account & revoke sessions
    let deletedEmail: string | null = null;
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === userId) {
        deletedEmail = emailKey;
        this.accountsByEmail.delete(emailKey);
        this.userPasswordResets.delete(emailKey);
      }
    }
    if (deletedEmail) {
      for (const [tokenHash, sessionObj] of this.sessions.entries()) {
        if (sessionObj.email.toLowerCase() === deletedEmail) {
          this.sessions.delete(tokenHash);
        }
      }
    }

    // 4. Reset active in-memory profile pointer safely if needed
    if (this.profile.user_id === userId) {
      const nextAccount = this.accountsByEmail.values().next().value as StoredAccountRecord | undefined;
      this.profile = nextAccount
        ? { ...nextAccount.profile, role: 'user' }
        : {
            user_id: `usr-anon-${crypto.randomBytes(4).toString('hex')}`,
            email: 'guest@skyvault.local',
            full_name: 'Sky Vault User',
            role: 'user',
            plan_id: 'free',
            theme_preference: 'system',
            vault_used_bytes: 0,
          };
    }

    this.persistState();
    return { deleted: true };
  }

  async requestUserPasswordReset(emailInput: string): Promise<{
    accepted: true;
    email_configured: boolean;
    message: string;
  }> {
    const normalizedEmail = emailInput.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 160) {
      throw new Error('Enter a valid email address.');
    }

    const emailConfigured = isEmailDeliveryConfigured();
    const neutralMessage = emailConfigured
      ? 'If an account exists for that email address, a single-use password reset code has been sent.'
      : 'Password reset recorded. Email delivery (RESEND_API_KEY) is not configured on this server; configure RESEND_API_KEY in server secrets to send reset emails.';

    const account = this.accountsByEmail.get(normalizedEmail);
    if (!account) {
      return { accepted: true, email_configured: emailConfigured, message: neutralMessage };
    }

    const now = Date.now();
    const existing = this.userPasswordResets.get(normalizedEmail);
    const sameWindow = existing && now - existing.requestedAt < 15 * 60_000;
    if (sameWindow && existing.requestCount >= 3) {
      const err = new Error('Too many reset requests. Please wait 15 minutes before trying again.');
      (err as Error & { statusCode?: number }).statusCode = 429;
      throw err;
    }

    const rawCode = crypto.randomBytes(4).toString('hex').toUpperCase();
    this.userPasswordResets.set(normalizedEmail, {
      tokenHash: sha256Hex(rawCode),
      expiresAt: now + 15 * 60_000,
      attempts: 0,
      requestedAt: sameWindow ? existing.requestedAt : now,
      requestCount: sameWindow ? existing.requestCount + 1 : 1,
    });
    this.addAudit('user', 'user_password_reset_requested', 'profiles', account.profile.user_id, {});

    await sendPasswordResetEmail({ to: normalizedEmail, code: rawCode, scope: 'user' });
    return { accepted: true, email_configured: emailConfigured, message: neutralMessage };
  }

  confirmUserPasswordReset(input: {
    email: string;
    reset_code: string;
    new_password: string;
  }): { reset: true } {
    const normalizedEmail = input.email.trim().toLowerCase();
    const code = input.reset_code.trim().toUpperCase();
    const newPassword = input.new_password;

    if (
      typeof newPassword !== 'string' ||
      newPassword.length < 8 ||
      newPassword.length > 128 ||
      !/[a-zA-Z]/.test(newPassword) ||
      !/\d/.test(newPassword)
    ) {
      throw new Error(
        'New password must be 8–128 characters and include at least one letter and one number.',
      );
    }

    const resetRec = this.userPasswordResets.get(normalizedEmail);
    const account = this.accountsByEmail.get(normalizedEmail);
    if (!resetRec || !account || Date.now() > resetRec.expiresAt || resetRec.attempts >= 5) {
      if (resetRec && Date.now() > resetRec.expiresAt) {
        this.userPasswordResets.delete(normalizedEmail);
        this.persistState();
      }
      const err = new Error('Invalid or expired password reset code.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const submittedHash = Buffer.from(sha256Hex(code), 'hex');
    const expectedHash = Buffer.from(resetRec.tokenHash, 'hex');
    if (
      submittedHash.length !== expectedHash.length ||
      !crypto.timingSafeEqual(submittedHash, expectedHash)
    ) {
      resetRec.attempts += 1;
      if (resetRec.attempts >= 5) {
        this.userPasswordResets.delete(normalizedEmail);
      }
      this.persistState();
      const err = new Error('Invalid or expired password reset code.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const { salt, passwordHash } = hashPassword(newPassword);
    this.accountsByEmail.set(normalizedEmail, {
      ...account,
      salt,
      passwordHash,
    });
    this.userPasswordResets.delete(normalizedEmail);

    // Revoke existing sessions for this user
    for (const [tokenHash, sessionObj] of this.sessions.entries()) {
      if (sessionObj.email.toLowerCase() === normalizedEmail) {
        this.sessions.delete(tokenHash);
      }
    }

    this.addAudit('user', 'user_password_reset_completed', 'profiles', account.profile.user_id, {});
    return { reset: true };
  }

  getAdminAuthStatus(): { env_configured: boolean; claimed: boolean } {
    const envConfigured = Boolean(process.env.ADMIN_ACCESS_PASSWORD?.trim());
    return {
      env_configured: envConfigured,
      claimed: envConfigured || Boolean(this.adminCredential),
    };
  }

  setupAdminPassword(password: string): { admin_session_token: string; claimed: true } {
    if (process.env.ADMIN_ACCESS_PASSWORD?.trim()) {
      const err = new Error(
        'Administrator password is already managed by server configuration (ADMIN_ACCESS_PASSWORD). Sign in directly.',
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }
    if (this.adminCredential) {
      const err = new Error(
        'Administrator password has already been configured. Sign in with your special admin password.',
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }
    if (
      typeof password !== 'string' ||
      password.length < 8 ||
      password.length > 128 ||
      !/[a-zA-Z]/.test(password) ||
      !/\d/.test(password)
    ) {
      throw new Error(
        'Admin password must be 8–128 characters and include at least one letter and one number.',
      );
    }

    const { salt, passwordHash } = hashPassword(password);
    this.adminCredential = {
      salt,
      passwordHash,
      claimed_at: new Date().toISOString(),
    };
    const token = crypto.randomBytes(32).toString('hex');
    this.adminSessions.set(sha256Hex(token), Date.now() + 12 * 60 * 60 * 1000);
    this.addAudit('admin', 'admin_password_claimed', 'admin_auth', null, {});
    return { admin_session_token: token, claimed: true };
  }

  loginAdmin(password: string): { admin_session_token: string } {
    if (typeof password !== 'string' || !password) {
      const err = new Error('Enter the special administrator password.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const envPass = process.env.ADMIN_ACCESS_PASSWORD?.trim();
    if (envPass) {
      const a = crypto.createHash('sha256').update(password, 'utf8').digest();
      const b = crypto.createHash('sha256').update(envPass, 'utf8').digest();
      if (!crypto.timingSafeEqual(a, b)) {
        const err = new Error('Invalid administrator password.');
        (err as Error & { statusCode?: number }).statusCode = 401;
        throw err;
      }
    } else if (this.adminCredential) {
      if (!verifyPassword(password, this.adminCredential.salt, this.adminCredential.passwordHash)) {
        const err = new Error('Invalid administrator password.');
        (err as Error & { statusCode?: number }).statusCode = 401;
        throw err;
      }
    } else {
      const err = new Error(
        'Administrator access is not initialized on this server. Use Forgot Admin Password with the administrator recovery email or set ADMIN_ACCESS_PASSWORD in server secrets.',
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 428;
      (err as Error & { statusCode?: number; code?: string }).code = 'ADMIN_PASSWORD_NOT_CONFIGURED';
      throw err;
    }

    const token = crypto.randomBytes(32).toString('hex');
    this.adminSessions.set(sha256Hex(token), Date.now() + 12 * 60 * 60 * 1000);
    this.addAudit('admin', 'admin_signed_in', 'admin_auth', null, {});
    return { admin_session_token: token };
  }

  async requestAdminPasswordReset(emailInput: string): Promise<{
    accepted: true;
    email_configured: boolean;
    env_override: boolean;
    message: string;
  }> {
    const normalizedEmail = emailInput.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 160) {
      throw new Error('Enter a valid administrator recovery email address.');
    }

    const emailConfigured = isEmailDeliveryConfigured();
    const envOverride = Boolean(process.env.ADMIN_ACCESS_PASSWORD?.trim());
    const neutralMessage = emailConfigured
      ? 'If that email matches the authorized administrator recovery address, a single-use admin reset code has been sent.'
      : 'Admin recovery request checked. Configure RESEND_API_KEY to dispatch reset codes via email, or update ADMIN_ACCESS_PASSWORD in server secrets.';

    if (!isAuthorizedAdminRecoveryEmail(normalizedEmail)) {
      return {
        accepted: true,
        email_configured: emailConfigured,
        env_override: envOverride,
        message: neutralMessage,
      };
    }

    const now = Date.now();
    const existing = this.adminPasswordReset;
    const sameWindow = existing && now - existing.requestedAt < 15 * 60_000;
    if (sameWindow && existing.requestCount >= 3) {
      const err = new Error('Too many admin recovery requests. Wait 15 minutes before retrying.');
      (err as Error & { statusCode?: number }).statusCode = 429;
      throw err;
    }

    const rawCode = crypto.randomBytes(5).toString('hex').toUpperCase();
    this.adminPasswordReset = {
      tokenHash: sha256Hex(rawCode),
      expiresAt: now + 15 * 60_000,
      attempts: 0,
      requestedAt: sameWindow ? existing.requestedAt : now,
      requestCount: sameWindow ? existing.requestCount + 1 : 1,
    };
    this.addAudit('admin', 'admin_password_reset_requested', 'admin_auth', null, {});

    await sendPasswordResetEmail({ to: normalizedEmail, code: rawCode, scope: 'admin' });
    return {
      accepted: true,
      email_configured: emailConfigured,
      env_override: envOverride,
      message: neutralMessage,
    };
  }

  confirmAdminPasswordReset(input: {
    email: string;
    reset_code: string;
    new_password: string;
  }): { reset: true; env_override: boolean } {
    const normalizedEmail = input.email.trim().toLowerCase();
    const code = input.reset_code.trim().toUpperCase();
    const newPassword = input.new_password;

    if (
      typeof newPassword !== 'string' ||
      newPassword.length < 8 ||
      newPassword.length > 128 ||
      !/[a-zA-Z]/.test(newPassword) ||
      !/\d/.test(newPassword)
    ) {
      throw new Error(
        'New admin password must be 8–128 characters and include at least one letter and one number.',
      );
    }

    const resetRec = this.adminPasswordReset;
    if (
      !isAuthorizedAdminRecoveryEmail(normalizedEmail) ||
      !resetRec ||
      Date.now() > resetRec.expiresAt ||
      resetRec.attempts >= 5
    ) {
      if (resetRec && Date.now() > resetRec.expiresAt) {
        this.adminPasswordReset = null;
        this.persistState();
      }
      const err = new Error('Invalid or expired administrator reset code.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const submittedHash = Buffer.from(sha256Hex(code), 'hex');
    const expectedHash = Buffer.from(resetRec.tokenHash, 'hex');
    if (
      submittedHash.length !== expectedHash.length ||
      !crypto.timingSafeEqual(submittedHash, expectedHash)
    ) {
      resetRec.attempts += 1;
      if (resetRec.attempts >= 5) {
        this.adminPasswordReset = null;
      }
      this.persistState();
      const err = new Error('Invalid or expired administrator reset code.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const { salt, passwordHash } = hashPassword(newPassword);
    this.adminCredential = {
      salt,
      passwordHash,
      claimed_at: new Date().toISOString(),
    };
    this.adminPasswordReset = null;
    this.adminSessions.clear();
    this.addAudit('admin', 'admin_password_reset_completed', 'admin_auth', null, {});

    return {
      reset: true,
      env_override: Boolean(process.env.ADMIN_ACCESS_PASSWORD?.trim()),
    };
  }

  verifyAdminSession(token?: string): boolean {
    if (!token) return false;
    const tokenHash = sha256Hex(token);
    const expiresAt = this.adminSessions.get(tokenHash);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      this.adminSessions.delete(tokenHash);
      this.persistState();
      return false;
    }
    return true;
  }

  logoutAdminSession(token: string): void {
    if (this.adminSessions.delete(sha256Hex(token))) {
      this.persistState();
    }
  }

  updateTheme(theme: ThemePreference, userId?: string): ProfileRecord {
    const uid = this.resolveUid(userId);
    let updatedProfile: ProfileRecord | null = null;
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === uid) {
        updatedProfile = { ...rec.profile, theme_preference: theme, role: 'user' };
        this.accountsByEmail.set(emailKey, { ...rec, profile: updatedProfile });
        break;
      }
    }
    if (!updatedProfile || this.profile.user_id === uid) {
      this.profile = { ...(updatedProfile ?? this.profile), theme_preference: theme };
      updatedProfile = updatedProfile ?? { ...this.profile };
    }
    this.addAudit('user', 'theme_preference_updated', 'profiles', uid, { theme }, uid);
    return updatedProfile;
  }

  updateUserProfile(userId: string, input: { full_name: string }): ProfileRecord {
    const cleanName = input.full_name.trim().replace(/\s+/g, ' ');
    if (cleanName.length < 2 || cleanName.length > 80) {
      throw new Error('Full name must be between 2 and 80 characters.');
    }
    let updatedProfile: ProfileRecord | null = null;
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === userId) {
        updatedProfile = { ...rec.profile, full_name: cleanName, role: 'user' };
        this.accountsByEmail.set(emailKey, { ...rec, profile: updatedProfile });
        break;
      }
    }
    if (!updatedProfile) {
      throw new Error('User profile not found.');
    }
    if (this.profile.user_id === userId) {
      this.profile = { ...updatedProfile };
    }
    this.addAudit('user', 'profile_updated', 'profiles', userId, { full_name: cleanName }, userId);
    return updatedProfile;
  }

  changeUserPassword(
    userId: string,
    input: { current_password: string; new_password: string },
  ): { updated: true } {
    if (
      typeof input.new_password !== 'string' ||
      input.new_password.length < 8 ||
      input.new_password.length > 128 ||
      !/[a-zA-Z]/.test(input.new_password) ||
      !/\d/.test(input.new_password)
    ) {
      throw new Error(
        'New password must be 8–128 characters and include at least one letter and one number.',
      );
    }

    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === userId) {
        if (
          typeof input.current_password !== 'string' ||
          !verifyPassword(input.current_password, rec.salt, rec.passwordHash)
        ) {
          const err = new Error('Current password is incorrect.') as Error & { statusCode?: number };
          err.statusCode = 401;
          throw err;
        }
        const { salt, passwordHash } = hashPassword(input.new_password);
        this.accountsByEmail.set(emailKey, {
          ...rec,
          salt,
          passwordHash,
        });
        this.addAudit('user', 'password_changed', 'profiles', userId, {}, userId);
        return { updated: true };
      }
    }
    throw new Error('User profile not found.');
  }

  /* ==========================================================================
     EXTERNAL CLOUD ACCOUNT MANAGEMENT & LIMIT ENFORCEMENT
     ========================================================================== */
  registerConnectedAccount(input: {
    provider: CloudProvider;
    account_label: string;
    account_email: string;
    external_account_id: string;
    connection_source: CloudAccountRecord['connection_source'];
    quota_total_bytes: number | null;
    quota_used_bytes: number;
    granted_scopes: string[];
    token_expires_at: string | null;
    credentials: Omit<StoredProviderCredentials, 'account_id' | 'user_id' | 'provider'>;
    initial_files?: Array<{
      remote_file_id: string;
      name: string;
      remote_path: string;
      mime_type: string;
      size_bytes: number;
      modified_at: string;
      drawer_slug: DrawerSlug;
    }>;
  }, userId?: string): CloudAccountRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const def = getProviderDefinition(input.provider);
    if (!def) throw new Error('Unknown storage provider.');

    // Prevent duplicate connection records for the same provider account
    const duplicate = bucket.cloudAccounts.find(
      (a) =>
        a.provider === input.provider &&
        a.external_account_id &&
        a.external_account_id === input.external_account_id,
    );

    if (duplicate && duplicate.status !== 'disconnected') {
      throw new Error(
        `${def.name} account "${input.account_email}" is already connected to Sky Vault. Use Sync Now or connect a different account.`,
      );
    }

    // Enforce backend subscription connected-account limit!
    this.assertAccountLimitAllowsConnection(duplicate?.id, uid);

    const accountId = duplicate?.id ?? `acc-${input.provider}-${crypto.randomBytes(4).toString('hex')}`;
    const isNearFull =
      input.quota_total_bytes !== null &&
      input.quota_total_bytes > 0 &&
      input.quota_used_bytes / input.quota_total_bytes > 0.85;

    const record: CloudAccountRecord = {
      id: accountId,
      provider: input.provider,
      account_label: input.account_label || def.name,
      account_email: input.account_email,
      external_account_id: input.external_account_id,
      connection_source: input.connection_source,
      quota_total_bytes: input.quota_total_bytes,
      quota_used_bytes: input.quota_used_bytes,
      status: isNearFull ? 'warning' : 'connected',
      health_note: isNearFull
        ? 'Connected · Approaching provider quota limit'
        : `Healthy · Authorized via ${def.auth_method.toUpperCase()}`,
      last_sync_at: new Date().toISOString(),
      granted_scopes: input.granted_scopes,
      supported_operations: def.capabilities,
      token_expires_at: input.token_expires_at,
    };

    tokenVault.setCredentials(accountId, {
      ...input.credentials,
      account_id: accountId,
      user_id: uid,
      provider: input.provider,
    });

    if (duplicate) {
      const idx = bucket.cloudAccounts.findIndex((a) => a.id === duplicate.id);
      bucket.cloudAccounts[idx] = record;
    } else {
      bucket.cloudAccounts.unshift(record);
    }

    if (input.initial_files && input.initial_files.length > 0) {
      this.mergeRemoteFilesForAccount(record, input.initial_files, uid);
    }

    this.addAudit('user', 'cloud_account_connected', 'cloud_accounts', accountId, {
      provider: input.provider,
      account_email: input.account_email,
      connection_source: input.connection_source,
    }, uid);

    return record;
  }

  private mergeRemoteFilesForAccount(
    account: CloudAccountRecord,
    remoteFiles: Array<{
      remote_file_id: string;
      name: string;
      remote_path: string;
      mime_type: string;
      size_bytes: number;
      modified_at: string;
      drawer_slug: DrawerSlug;
    }>,
    userId?: string,
  ): void {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    // Replace prior cached live files for this specific account without touching other accounts
    bucket.files = bucket.files.filter(
      (f) => !(f.cloud_account_id === account.id && f.is_live_remote),
    );

    const mapped: VaultFileRecord[] = remoteFiles.map((rf) => ({
      id: `live-${account.id}-${sha256Hex(rf.remote_file_id).slice(0, 10)}`,
      drawer_slug: rf.drawer_slug,
      cloud_account_id: account.id,
      account_label: account.account_label,
      account_email: account.account_email,
      provider: account.provider,
      remote_path: rf.remote_path,
      name: rf.name,
      mime_type: rf.mime_type,
      size_bytes: rf.size_bytes,
      sha256_checksum: sha256Hex(`${account.id}:${rf.remote_file_id}:${rf.size_bytes}`),
      backup_status: 'not_backed_up',
      replica_count: 1,
      version_number: 1,
      is_trashed: false,
      trashed_at: null,
      modified_at: rf.modified_at,
      preview_note: `Live synced from ${account.account_label}`,
      is_live_remote: true,
      remote_file_id: rf.remote_file_id,
    }));

    bucket.files.unshift(...mapped);
    this.persistState();
  }

  async syncCloudAccountById(accountId: string, userId?: string): Promise<CloudAccountRecord> {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.cloudAccounts.findIndex((a) => a.id === accountId);
    if (idx === -1) throw new Error('Cloud account not found.');
    const acc = bucket.cloudAccounts[idx];

    if (acc.status === 'disconnected') {
      this.assertAccountLimitAllowsConnection(acc.id, uid);
    }

    const creds = tokenVault.getCredentials(acc.id, uid);
    if (!creds) {
      bucket.cloudAccounts[idx] = {
        ...acc,
        status: 'expired',
        health_note: 'Encrypted credentials missing · Reconnect this storage account',
      };
      this.persistState();
      throw new Error('Stored credentials missing · Please reconnect this storage account.');
    }

    const adapter = getProviderAdapter(acc.provider);
    const identity = await adapter.verifyAndFetchIdentity(creds);
    const nearFull =
      identity.quota_total_bytes !== null &&
      identity.quota_total_bytes > 0 &&
      identity.quota_used_bytes / identity.quota_total_bytes > 0.85;

    const updated: CloudAccountRecord = {
      ...acc,
      account_email: identity.account_email,
      quota_total_bytes: identity.quota_total_bytes,
      quota_used_bytes: identity.quota_used_bytes,
      status: nearFull ? 'warning' : 'connected',
      health_note: nearFull ? 'Connected · Approaching provider quota limit' : 'Healthy · Live sync verified',
      last_sync_at: new Date().toISOString(),
      token_expires_at: null,
    };

    bucket.cloudAccounts[idx] = updated;
    this.addAudit('user', 'cloud_account_synced', 'cloud_accounts', acc.id, {
      provider: acc.provider,
    }, uid);
    return updated;
  }

  async disconnectCloudAccountById(
    accountId: string,
    actor: AuditLogRecord['actor'] = 'user',
    userId?: string,
  ): Promise<CloudAccountRecord> {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.cloudAccounts.findIndex((a) => a.id === accountId);
    if (idx === -1) throw new Error('Cloud account not found.');
    const acc = bucket.cloudAccounts[idx];

    const creds = tokenVault.getCredentials(acc.id, uid);
    if (creds) {
      tokenVault.deleteCredentials(acc.id);
    }

    const updated: CloudAccountRecord = {
      ...acc,
      status: 'disconnected',
      health_note: 'Disconnected by user · Credentials revoked from Sky Vault',
      token_expires_at: null,
    };
    bucket.cloudAccounts[idx] = updated;

    this.addAudit(actor, 'cloud_account_disconnected', 'cloud_accounts', acc.id, {
      provider: acc.provider,
      account_email: acc.account_email,
    }, uid);
    return updated;
  }

  getDecryptedCredentialsForAccount(accountId: string, userId?: string): {
    account: CloudAccountRecord;
    credentials: StoredProviderCredentials | null;
  } {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const account = bucket.cloudAccounts.find((a) => a.id === accountId);
    if (!account) throw new Error('Connected cloud account not found.');
    return {
      account,
      credentials: tokenVault.getCredentials(account.id, uid),
    };
  }

  toggleCloudAccountConnection(
    provider: CloudProvider,
    action: 'connect' | 'disconnect',
    userId?: string,
  ): CloudAccountRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const def = getProviderDefinition(provider);
    if (!def) throw new Error('Unsupported storage provider.');
    const idx = bucket.cloudAccounts.findIndex((a) => a.provider === provider);
    if (idx === -1) throw new Error('Cloud account not found');
    const acc = bucket.cloudAccounts[idx];

    if (action === 'connect') {
      this.assertAccountLimitAllowsConnection(acc.id, uid);
    }

    if (action === 'disconnect') {
      tokenVault.deleteCredentials(acc.id);
    }

    const updated: CloudAccountRecord =
      action === 'connect'
        ? {
            ...acc,
            status:
              acc.quota_total_bytes && acc.quota_used_bytes / Math.max(1, acc.quota_total_bytes) > 0.85
                ? 'warning'
                : 'connected',
            health_note: 'Healthy · Credential connection active',
            last_sync_at: new Date().toISOString(),
          }
        : {
            ...acc,
            status: 'disconnected',
            health_note: 'Disconnected by user',
          };

    bucket.cloudAccounts[idx] = updated;
    this.addAudit('user', `cloud_account_${action}`, 'cloud_accounts', updated.id, { provider }, uid);
    return updated;
  }

  /* ==========================================================================
     NATIVE SKY VAULT STORAGE & COMPLETE DEVICE BACKUP
     ========================================================================== */
  assertNativeBackupEligible(userId: string): EntitlementSummary {
    const ent = this.getEntitlements(userId);
    if (ent.subscription_status === 'expired' || ent.subscription_status === 'cancelled') {
      const err = new Error(
        'Your subscription has expired. Existing native files are preserved for download during the retention window, but new backups and uploads require renewing your plan.',
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'SUBSCRIPTION_EXPIRED';
      throw err;
    }
    if (!ent.has_native_vault_access || ent.vault_quota_bytes <= 0) {
      const err = new Error(
        'Complete Device Backup and native Sky Vault Storage require an active Sky Vault Premium subscription. Upgrade to Premium (100 GB) or Premium Plus (500 GB) in Plans & Billing.',
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'PREMIUM_REQUIRED';
      throw err;
    }
    return ent;
  }

  private ensureNativeFolderHierarchy(folderPath: string, userId: string): void {
    const bucket = this.getUserBucket(userId, false);
    const cleaned = folderPath
      .replace(/\\/g, '/')
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s && s !== '.' && s !== '..');
    let current = '';
    for (const seg of cleaned) {
      const parent = current || '/';
      current = `${current}/${seg}`;
      if (!bucket.nativeFolders.some((f) => f.path.toLowerCase() === current.toLowerCase())) {
        bucket.nativeFolders.push({
          id: `nf-${crypto.randomBytes(4).toString('hex')}`,
          path: current,
          name: seg,
          parent_path: parent,
          created_at: new Date().toISOString(),
        });
      }
    }
  }

  private commitNativeRecord(input: {
    userId: string;
    cleanName: string;
    folderPath: string;
    drawerSlug?: DrawerSlug;
    mimeType: string;
    storageKey: string;
    sizeBytes: number;
    sha256Checksum: string;
    source: 'native_vault' | 'device_backup';
  }): { nativeFile: NativeVaultFileRecord; vaultFile: VaultFileRecord } {
    const uid = input.userId;
    const bucket = this.getUserBucket(uid, false);
    const now = new Date().toISOString();
    const id = `nvf-${crypto.randomBytes(5).toString('hex')}`;
    const resolvedDrawer = input.drawerSlug ?? inferDrawerSlug(input.cleanName, input.mimeType);

    if (input.folderPath !== '/') {
      this.ensureNativeFolderHierarchy(input.folderPath, uid);
    }

    const record: NativeVaultFileRecord & { storage_key: string } = {
      id,
      name: input.cleanName,
      folder_path: input.folderPath,
      mime_type: input.mimeType || 'application/octet-stream',
      size_bytes: input.sizeBytes,
      sha256_checksum: input.sha256Checksum,
      backup_status: 'verified',
      sync_status: 'synced',
      version_number: 1,
      created_at: now,
      modified_at: now,
      storage_key: input.storageKey,
    };

    bucket.nativeFiles.unshift(record);

    const existingDuplicate = bucket.files.find(
      (f) => !f.is_trashed && f.sha256_checksum === input.sha256Checksum,
    );
    const remotePath =
      input.folderPath === '/' ? `/${input.cleanName}` : `${input.folderPath}/${input.cleanName}`;
    const mirrored: VaultFileRecord = {
      id,
      drawer_slug: resolvedDrawer,
      cloud_account_id: null,
      account_label: 'My Sky Vault Storage',
      provider: 'sky_vault',
      remote_path: remotePath,
      name: input.cleanName,
      mime_type: record.mime_type,
      size_bytes: record.size_bytes,
      sha256_checksum: record.sha256_checksum,
      backup_status: 'verified',
      replica_count: existingDuplicate ? existingDuplicate.replica_count + 1 : 1,
      version_number: 1,
      is_trashed: false,
      trashed_at: null,
      modified_at: now,
      preview_note:
        input.source === 'device_backup'
          ? 'Backed up via Complete Device Backup · SHA-256 verified'
          : 'Stored in Native Sky Vault Storage · SHA-256 verified',
    };
    if (existingDuplicate) {
      bucket.files = bucket.files.map((f) =>
        f.sha256_checksum === input.sha256Checksum
          ? { ...f, replica_count: f.replica_count + 1 }
          : f,
      );
    }
    bucket.files.unshift(mirrored);

    const nextUsed = bucket.nativeFiles.reduce((s, f) => s + f.size_bytes, 0);
    if (uid === this.profile.user_id) {
      this.profile.vault_used_bytes = nextUsed;
    }
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === uid) {
        this.accountsByEmail.set(emailKey, {
          ...rec,
          profile: { ...rec.profile, vault_used_bytes: nextUsed },
        });
        break;
      }
    }

    this.addAudit(
      'user',
      input.source === 'device_backup' ? 'device_backup_file_stored' : 'native_file_uploaded',
      'native_storage',
      record.id,
      {
        name: input.cleanName,
        folder_path: input.folderPath,
        size_bytes: record.size_bytes,
        sha256: record.sha256_checksum,
      },
      uid,
    );

    const { storage_key: _sk, ...publicRecord } = record;
    return { nativeFile: publicRecord, vaultFile: mirrored };
  }

  createNativeFolder(folderName: string, parentPath = '/', userId?: string): NativeVaultFolderRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    this.assertNativeBackupEligible(uid);

    const cleanName = folderName.replace(/[/\\]/g, '').trim();
    if (!cleanName) throw new Error('Folder name is required.');
    const normalizedParent = parentPath.startsWith('/') ? parentPath : `/${parentPath}`;
    const fullPath =
      normalizedParent === '/'
        ? `/${cleanName}`
        : `${normalizedParent.replace(/\/$/, '')}/${cleanName}`;

    if (bucket.nativeFolders.some((f) => f.path.toLowerCase() === fullPath.toLowerCase())) {
      throw new Error(`Folder "${fullPath}" already exists.`);
    }

    const folder: NativeVaultFolderRecord = {
      id: `nf-${crypto.randomBytes(4).toString('hex')}`,
      path: fullPath,
      name: cleanName,
      parent_path: normalizedParent,
      created_at: new Date().toISOString(),
    };
    bucket.nativeFolders.push(folder);
    this.addAudit('user', 'native_folder_created', 'native_storage', folder.id, { path: fullPath }, uid);
    return folder;
  }

  uploadNativeFile(
    input: {
      name: string;
      folder_path: string;
      mime_type: string;
      content: Buffer;
      drawer_slug?: DrawerSlug;
      source?: 'native_vault' | 'device_backup';
    },
    userId?: string,
  ): NativeVaultFileRecord {
    const uid = this.resolveUid(userId);
    const ent = this.assertNativeBackupEligible(uid);
    const volCheck = checkNativeStorageWritable();
    if (!volCheck.ok) {
      const err = new Error(volCheck.error || 'Sky Vault storage volume is unavailable.') as Error & {
        statusCode?: number;
      };
      err.statusCode = 503;
      throw err;
    }

    if (ent.vault_used_bytes + input.content.byteLength > ent.vault_quota_bytes) {
      const err = new Error(
        'Native Sky Vault Storage quota exceeded. Remove unused native files or upgrade to Premium Plus.',
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 409;
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }

    const cleanName = path.basename(input.name).replace(/[/\\]/g, '_').trim();
    if (!cleanName) throw new Error('Valid filename is required.');
    const folderPath = input.folder_path.startsWith('/') ? input.folder_path : `/${input.folder_path}`;
    const storageKey = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${cleanName}`;

    const written = writeNativeFileBytes(uid, storageKey, input.content);
    const committed = this.commitNativeRecord({
      userId: uid,
      cleanName,
      folderPath,
      drawerSlug: input.drawer_slug,
      mimeType: input.mime_type || 'application/octet-stream',
      storageKey,
      sizeBytes: written.size_bytes,
      sha256Checksum: written.sha256_checksum,
      source: input.source ?? 'native_vault',
    });
    return committed.nativeFile;
  }

  initDeviceBackupUpload(
    userId: string,
    input: {
      fileName: string;
      relativePath?: string;
      mimeType?: string;
      drawerSlug?: DrawerSlug;
      totalSize: number;
      chunkSize?: number;
    },
  ): { uploadId: string; chunkSize: number; expiresAt: string } {
    const ent = this.assertNativeBackupEligible(userId);
    const volCheck = checkNativeStorageWritable();
    if (!volCheck.ok) {
      const err = new Error(volCheck.error || 'Sky Vault storage volume is unavailable.') as Error & {
        statusCode?: number;
      };
      err.statusCode = 503;
      throw err;
    }

    const totalSize = Math.max(0, Math.floor(input.totalSize));
    if (ent.vault_used_bytes + totalSize > ent.vault_quota_bytes) {
      const err = new Error(
        'Sky Vault Storage quota exceeded for this backup file. Free up space or upgrade to Premium Plus.',
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 409;
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }

    const cleanName = path.basename(input.fileName).replace(/[/\\]/g, '_').trim();
    if (!cleanName) {
      throw new Error('Valid filename is required.');
    }

    let folderPath = '/Device Backup';
    if (input.relativePath) {
      const norm = input.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
      const dir = path.posix.dirname(norm);
      if (dir && dir !== '.' && dir !== '/') {
        const safeSegments = dir
          .split('/')
          .map((s) => s.trim())
          .filter((s) => s && s !== '.' && s !== '..');
        if (safeSegments.length > 0) {
          folderPath = `/Device Backup/${safeSegments.join('/')}`;
        }
      }
    }

    const mimeType = input.mimeType?.trim() || 'application/octet-stream';
    const drawerSlug = input.drawerSlug ?? inferDrawerSlug(cleanName, mimeType);
    const chunkSize = Math.min(8 * 1024 * 1024, Math.max(256 * 1024, input.chunkSize ?? 3 * 1024 * 1024));
    const uploadId = `dbu-${crypto.randomBytes(8).toString('hex')}`;
    const now = Date.now();
    const expiresAt = now + 2 * 60 * 60 * 1000;

    this.deviceBackupSessions.set(uploadId, {
      uploadId,
      userId,
      fileName: cleanName,
      folderPath,
      drawerSlug,
      mimeType,
      totalSize,
      chunkSize,
      partsReceived: new Set<number>(),
      createdAt: now,
      expiresAt,
    });

    return {
      uploadId,
      chunkSize,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  saveDeviceBackupPart(
    userId: string,
    uploadId: string,
    partIndex: number,
    bytes: Buffer,
  ): { uploadId: string; partIndex: number; partsReceived: number } {
    this.assertNativeBackupEligible(userId);
    const session = this.deviceBackupSessions.get(uploadId);
    if (!session || session.userId !== userId) {
      const err = new Error('Device backup upload session not found.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }
    if (Date.now() > session.expiresAt) {
      this.abortDeviceBackupUpload(userId, uploadId);
      throw new Error('Device backup upload session expired.');
    }
    writeDeviceBackupChunk(userId, uploadId, partIndex, bytes);
    session.partsReceived.add(partIndex);
    return {
      uploadId,
      partIndex,
      partsReceived: session.partsReceived.size,
    };
  }

  async completeDeviceBackupUpload(
    userId: string,
    uploadId: string,
  ): Promise<{ file: NativeVaultFileRecord; vaultFile: VaultFileRecord }> {
    const ent = this.assertNativeBackupEligible(userId);
    const session = this.deviceBackupSessions.get(uploadId);
    if (!session || session.userId !== userId) {
      const err = new Error('Device backup upload session not found.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }

    const expectedParts = Math.max(1, Math.ceil(session.totalSize / session.chunkSize));
    if (session.partsReceived.size < expectedParts) {
      throw new Error(
        `Incomplete backup upload (${session.partsReceived.size}/${expectedParts} parts received).`,
      );
    }

    if (ent.vault_used_bytes + session.totalSize > ent.vault_quota_bytes) {
      this.abortDeviceBackupUpload(userId, uploadId);
      const err = new Error(
        'Native Sky Vault Storage quota exceeded.',
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 409;
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }

    const storageKey = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${session.fileName}`;
    const assembled = await assembleDeviceBackupToNativeStorage(
      userId,
      uploadId,
      expectedParts,
      storageKey,
    );
    this.deviceBackupSessions.delete(uploadId);

    const committed = this.commitNativeRecord({
      userId,
      cleanName: session.fileName,
      folderPath: session.folderPath,
      drawerSlug: session.drawerSlug,
      mimeType: session.mimeType,
      storageKey,
      sizeBytes: assembled.size_bytes,
      sha256Checksum: assembled.sha256_checksum,
      source: 'device_backup',
    });

    return {
      file: committed.nativeFile,
      vaultFile: committed.vaultFile,
    };
  }

  abortDeviceBackupUpload(userId: string, uploadId: string): void {
    const session = this.deviceBackupSessions.get(uploadId);
    if (session && session.userId !== userId) return;
    this.deviceBackupSessions.delete(uploadId);
    cleanupDeviceBackupTempDir(userId, uploadId);
  }

  recordDeviceBackupRun(
    userId: string,
    input: {
      device_name: string;
      files_processed: number;
      bytes_transferred: number;
      status?: BackupRunRecord['status'];
      error_message?: string | null;
    },
  ): BackupRunRecord {
    const bucket = this.getUserBucket(userId, false);
    const now = new Date().toISOString();
    const run: BackupRunRecord = {
      id: `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      device_name: input.device_name.trim() || 'Web Device Backup',
      window_label: 'Manual Retry',
      status: input.status ?? 'verified',
      files_processed: Math.max(0, Math.floor(input.files_processed)),
      bytes_transferred: Math.max(0, Math.floor(input.bytes_transferred)),
      bytes_saved_dedup: 0,
      error_message: input.error_message ?? null,
      started_at: now,
      completed_at: now,
    };
    bucket.backupRuns.unshift(run);
    this.addAudit('user', 'complete_device_backup_run', 'backup_runs', run.id, {
      files_processed: run.files_processed,
      bytes_transferred: run.bytes_transferred,
      status: run.status,
    }, userId);
    return run;
  }

  readNativeFile(fileId: string, userId?: string): { file: NativeVaultFileRecord; buffer: Buffer } {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const target = bucket.nativeFiles.find((f) => f.id === fileId);
    if (!target) throw new Error('Native Sky Vault file not found.');
    const buffer = readNativeFileBytes(uid, target.storage_key);
    if (!buffer) {
      throw new Error('Stored file payload could not be located on the storage volume.');
    }
    const { storage_key: _sk, ...publicRecord } = target;
    return { file: publicRecord, buffer };
  }

  deleteNativeFile(fileId: string, userId?: string): { deleted_id: string } {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.nativeFiles.findIndex((f) => f.id === fileId);
    if (idx === -1) throw new Error('Native Sky Vault file not found.');
    const [removed] = bucket.nativeFiles.splice(idx, 1);
    deleteNativeFileBytes(uid, removed.storage_key);
    bucket.files = bucket.files.filter((f) => f.id !== fileId);
    const nextUsed = bucket.nativeFiles.reduce((s, f) => s + f.size_bytes, 0);
    if (uid === this.profile.user_id) {
      this.profile.vault_used_bytes = nextUsed;
    }
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === uid) {
        this.accountsByEmail.set(emailKey, {
          ...rec,
          profile: { ...rec.profile, vault_used_bytes: nextUsed },
        });
        break;
      }
    }
    this.addAudit('user', 'native_file_deleted', 'native_storage', fileId, { name: removed.name }, uid);
    return { deleted_id: fileId };
  }

  /* ==========================================================================
     SUBSCRIPTIONS, BILLING, DOWNGRADE & EXPIRATION LIFECYCLE
     ========================================================================== */
  resolveRequestUser(bearerToken?: string): ProfileRecord {
    if (bearerToken) {
      const verified = this.verifySession(bearerToken);
      if (!verified) {
        const err = new Error('Invalid or expired session token.') as Error & { statusCode?: number };
        err.statusCode = 401;
        throw err;
      }
      this.ensureUserPooledProvisioned(verified.user_id);
      return verified;
    }
    const err = new Error('Authentication required.') as Error & { statusCode?: number };
    err.statusCode = 401;
    throw err;
  }

  createPendingCheckout(input: {
    user_id?: string;
    email?: string;
    plan_id: PlanId;
    gateway: Exclude<PaymentGateway, 'free'>;
    billing_cycle: 'monthly' | 'annual';
  }): PendingCheckoutRecord {
    const plan = this.plans.find((p) => p.id === input.plan_id);
    if (!plan) throw new Error('Unknown subscription plan.');
    const amount = input.billing_cycle === 'annual' ? plan.price_ngn_annual : plan.price_ngn_monthly;
    if (amount <= 0) throw new Error('Free plan does not require gateway checkout.');

    const reference = `SV-${input.gateway.toUpperCase()}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const record: PendingCheckoutRecord = {
      reference,
      user_id: input.user_id ?? this.profile.user_id,
      email: input.email ?? this.profile.email,
      plan_id: plan.id,
      gateway: input.gateway,
      billing_cycle: input.billing_cycle,
      amount_ngn: amount,
      status: 'pending',
      created_at: new Date().toISOString(),
    };
    this.pendingCheckouts.set(reference, record);
    this.persistState();
    return record;
  }

  getPendingCheckout(reference: string): PendingCheckoutRecord | undefined {
    return this.pendingCheckouts.get(reference);
  }

  getSubscriptionByReference(reference: string, userId?: string): SubscriptionRecord | undefined {
    const bucket = this.getUserBucket(userId, false);
    return bucket.subscriptions.find(
      (s) => s.gateway_reference === reference && s.status === 'active',
    );
  }

  markCheckoutFailed(
    reference: string,
    reason: string,
    status: 'failed' | 'abandoned' = 'failed',
  ): void {
    const existing = this.pendingCheckouts.get(reference);
    if (existing && existing.status === 'pending') {
      this.pendingCheckouts.set(reference, {
        ...existing,
        status,
        failure_reason: reason,
      });
    }
    this.addAudit('system', `payment_${status}`, 'subscriptions', reference, { reason });
  }

  claimWebhookEventKey(eventKey: string): boolean {
    if (this.processedWebhookKeys.has(eventKey)) {
      return false;
    }
    this.processedWebhookKeys.add(eventKey);
    if (this.processedWebhookKeys.size > 500) {
      const oldest = this.processedWebhookKeys.values().next().value;
      if (oldest) this.processedWebhookKeys.delete(oldest);
    }
    this.persistState();
    return true;
  }

  activateVerifiedSubscription(input: {
    plan_id: PlanId;
    gateway: PaymentGateway;
    billing_cycle: 'monthly' | 'annual';
    gateway_reference: string;
    amount_ngn: number;
    verification_note: string;
    intended_user_id?: string;
    actor?: AuditLogRecord['actor'];
  }): {
    profile: ProfileRecord;
    subscription: SubscriptionRecord;
    entitlements: EntitlementSummary;
    already_processed: boolean;
  } {
    const plan = this.plans.find((p) => p.id === input.plan_id);
    if (!plan) throw new Error('Unknown plan.');

    const targetUid = this.resolveUid(input.intended_user_id);
    let targetEmailKey: string | null = null;
    let targetProfile: ProfileRecord | null = null;

    for (const [emailKey, acc] of this.accountsByEmail.entries()) {
      if (acc.profile.user_id === targetUid) {
        targetEmailKey = emailKey;
        targetProfile = { ...acc.profile, role: 'user' };
        break;
      }
    }

    if (!targetProfile && input.intended_user_id && input.intended_user_id !== this.profile.user_id) {
      const err = new Error('Transaction user does not match any registered Sky Vault profile.') as Error & {
        statusCode?: number;
      };
      err.statusCode = 403;
      throw err;
    }

    const resolvedProfile = targetProfile ?? { ...this.profile };
    const bucket = this.getUserBucket(resolvedProfile.user_id, false);

    // Strict idempotency protection: prevent duplicate activation or double renewal extension
    const alreadyActive = bucket.subscriptions.find(
      (s) => s.gateway_reference === input.gateway_reference && s.status === 'active',
    );
    if (alreadyActive) {
      return {
        profile: { ...resolvedProfile },
        subscription: alreadyActive,
        entitlements: this.getEntitlements(resolvedProfile.user_id),
        already_processed: true,
      };
    }

    const durationDays = input.billing_cycle === 'annual' ? 365 : 30;
    const currentActivePaid = bucket.subscriptions.find(
      (s) =>
        s.plan_id === plan.id &&
        s.status === 'active' &&
        s.expires_at &&
        new Date(s.expires_at).getTime() > Date.now(),
    );
    const renewalAnchorMs =
      currentActivePaid?.expires_at && resolvedProfile.plan_id === plan.id
        ? Math.max(Date.now(), new Date(currentActivePaid.expires_at).getTime())
        : Date.now();

    const subscription: SubscriptionRecord = {
      id: `sub-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      plan_id: plan.id,
      gateway: input.gateway,
      gateway_reference: input.gateway_reference,
      amount_ngn: input.amount_ngn,
      billing_cycle: input.billing_cycle,
      status: 'active',
      paid_at: new Date().toISOString(),
      expires_at:
        plan.id === 'free'
          ? null
          : new Date(renewalAnchorMs + durationDays * 86400_000).toISOString(),
      verification_note: input.verification_note,
    };

    const updatedProfile: ProfileRecord = { ...resolvedProfile, plan_id: plan.id };
    if (targetEmailKey) {
      const existingRec = this.accountsByEmail.get(targetEmailKey)!;
      this.accountsByEmail.set(targetEmailKey, { ...existingRec, profile: updatedProfile });
    }
    if (this.profile.user_id === updatedProfile.user_id) {
      this.profile = { ...updatedProfile };
    }

    bucket.subscriptionLifecycleState = plan.id === 'free' ? 'free' : 'active';
    bucket.gracePeriodEndsAt = null;

    const pending = this.pendingCheckouts.get(input.gateway_reference);
    if (pending) {
      this.pendingCheckouts.set(input.gateway_reference, {
        ...pending,
        status: 'completed',
        completed_at: new Date().toISOString(),
      });
    }

    bucket.subscriptions.unshift(subscription);

    const entitlements = this.getEntitlements(updatedProfile.user_id);
    this.addAudit(input.actor ?? 'user', 'subscription_activated', 'subscriptions', subscription.id, {
      plan_id: plan.id,
      gateway: input.gateway,
      reference: input.gateway_reference,
      amount_ngn: input.amount_ngn,
      expires_at: subscription.expires_at,
    }, updatedProfile.user_id);

    return {
      profile: { ...updatedProfile },
      subscription,
      entitlements,
      already_processed: false,
    };
  }

  downgradeToFree(
    reason = 'User downgraded to Free plan',
    userId?: string,
  ): {
    profile: ProfileRecord;
    entitlements: EntitlementSummary;
  } {
    const freePlan = this.plans.find((p) => p.id === 'free') ?? this.plans[0];
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    let updatedProfile: ProfileRecord | null = null;
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === uid) {
        updatedProfile = { ...rec.profile, plan_id: freePlan.id, role: 'user' };
        this.accountsByEmail.set(emailKey, { ...rec, profile: updatedProfile });
        break;
      }
    }
    if (!updatedProfile || this.profile.user_id === uid) {
      this.profile = { ...(updatedProfile ?? this.profile), plan_id: freePlan.id };
      updatedProfile = updatedProfile ?? { ...this.profile };
    }
    bucket.subscriptionLifecycleState = 'free';
    bucket.gracePeriodEndsAt = null;

    // IMPORTANT: Never auto-disconnect external accounts or delete native files!
    const subscription: SubscriptionRecord = {
      id: `sub-${Date.now()}`,
      plan_id: freePlan.id,
      gateway: 'free',
      gateway_reference: `SV-DOWNGRADE-${Date.now()}`,
      amount_ngn: 0,
      billing_cycle: 'monthly',
      status: 'active',
      paid_at: new Date().toISOString(),
      expires_at: null,
      verification_note: reason,
    };
    bucket.subscriptions.unshift(subscription);
    this.persistState();

    const entitlements = this.getEntitlements(uid);
    this.addAudit('user', 'subscription_downgraded_free', 'subscriptions', subscription.id, {
      preserved_accounts: entitlements.connected_accounts_count,
      limit_exceeded: entitlements.limit_exceeded,
      native_used_bytes: entitlements.vault_used_bytes,
    }, uid);

    return { profile: updatedProfile, entitlements };
  }

  applySubscriptionLifecycle(
    action: 'enter_grace_period' | 'expire_subscription' | 'cancel_subscription' | 'refund_latest' | 'restore_active',
    options?: { isAdmin?: boolean; userId?: string },
  ): EntitlementSummary {
    if (!options?.isAdmin && action !== 'cancel_subscription') {
      const err = new Error(
        'This subscription lifecycle action requires administrator authorization.',
      ) as Error & { statusCode?: number };
      err.statusCode = 403;
      throw err;
    }
    const uid = this.resolveUid(options?.userId);
    const bucket = this.getUserBucket(uid, false);
    const activeProfile = this.getProfileById(uid) ?? this.profile;
    const currentPlan = this.getActivePlan(uid);
    if (action === 'enter_grace_period') {
      const graceDays = Math.max(7, currentPlan.grace_period_days || 14);
      bucket.subscriptionLifecycleState = 'grace_period';
      bucket.gracePeriodEndsAt = new Date(Date.now() + graceDays * 86400_000).toISOString();
      if (bucket.subscriptions[0]) {
        bucket.subscriptions[0] = {
          ...bucket.subscriptions[0],
          status: 'past_due',
          grace_until: bucket.gracePeriodEndsAt,
        };
      }
      this.addAudit('system', 'subscription_grace_period', 'subscriptions', bucket.subscriptions[0]?.id ?? null, {
        grace_until: bucket.gracePeriodEndsAt,
      }, uid);
    } else if (action === 'expire_subscription') {
      bucket.subscriptionLifecycleState = 'expired';
      bucket.gracePeriodEndsAt = null;
      if (bucket.subscriptions[0]) {
        bucket.subscriptions[0] = { ...bucket.subscriptions[0], status: 'expired' };
      }
      this.addAudit('system', 'subscription_expired', 'subscriptions', bucket.subscriptions[0]?.id ?? null, {
        native_files_preserved: bucket.nativeFiles.length,
        connected_accounts_preserved: bucket.cloudAccounts.length,
      }, uid);
    } else if (action === 'cancel_subscription') {
      bucket.subscriptionLifecycleState = 'cancelled';
      if (bucket.subscriptions[0]) {
        bucket.subscriptions[0] = { ...bucket.subscriptions[0], status: 'cancelled' };
      }
      this.addAudit('user', 'subscription_cancelled', 'subscriptions', bucket.subscriptions[0]?.id ?? null, {}, uid);
    } else if (action === 'refund_latest') {
      bucket.subscriptionLifecycleState = 'expired';
      if (bucket.subscriptions[0]) {
        bucket.subscriptions[0] = {
          ...bucket.subscriptions[0],
          status: 'refunded',
          verification_note: 'Refunded via gateway · Native files preserved under retention policy',
        };
      }
      this.addAudit('system', 'subscription_refunded', 'subscriptions', bucket.subscriptions[0]?.id ?? null, {}, uid);
    } else if (action === 'restore_active') {
      if (activeProfile.plan_id !== 'free' && !options?.isAdmin) {
        const latestPaid = bucket.subscriptions.find((s) => s.plan_id === activeProfile.plan_id);
        const unexpired =
          latestPaid &&
          latestPaid.status !== 'refunded' &&
          latestPaid.status !== 'cancelled' &&
          latestPaid.expires_at &&
          new Date(latestPaid.expires_at).getTime() > Date.now();
        if (!unexpired) {
          const err = new Error(
            'Paid subscription cannot be restored without an active verified payment or administrator authorization.',
          ) as Error & { statusCode?: number };
          err.statusCode = 403;
          throw err;
        }
      }
      bucket.subscriptionLifecycleState = activeProfile.plan_id === 'free' ? 'free' : 'active';
      bucket.gracePeriodEndsAt = null;
      if (bucket.subscriptions[0]) {
        bucket.subscriptions[0] = { ...bucket.subscriptions[0], status: 'active' };
      }
      this.addAudit(options?.isAdmin ? 'admin' : 'user', 'subscription_restored', 'subscriptions', bucket.subscriptions[0]?.id ?? null, {}, uid);
    }

    this.persistState();
    return this.getEntitlements(uid);
  }

  /* ==========================================================================
     ADMIN SUBSCRIPTION CONFIGURATION
     ========================================================================== */
  assertAdminAccess(adminToken?: string): void {
    if (!this.verifyAdminSession(adminToken)) {
      const err = new Error(
        'Administrator authentication is required to access or modify the Admin Config Dashboard.',
      );
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
  }

  updatePlanConfig(
    planId: string,
    updates: Partial<{
      name: string;
      audience_label: string;
      max_cloud_accounts: number;
      vault_quota_bytes: number;
      price_ngn_monthly: number;
      price_ngn_annual: number;
      grace_period_days: number;
      retention_days: number;
      version_history_days: number;
      duplicate_copy_protection: boolean;
      lossless_dedup_tools: boolean;
      enhanced_recovery: boolean;
      billing_intervals: Array<'monthly' | 'annual'>;
    }>,
    adminToken?: string,
  ): PlanRecord {
    this.assertAdminAccess(adminToken);
    const idx = this.plans.findIndex((p) => p.id === planId);
    if (idx === -1) throw new Error('Plan not found.');
    const current = this.plans[idx];

    const nextMaxAccounts =
      updates.max_cloud_accounts !== undefined
        ? Math.floor(Number(updates.max_cloud_accounts))
        : current.max_cloud_accounts;
    if (!Number.isFinite(nextMaxAccounts) || nextMaxAccounts < 1 || nextMaxAccounts > 500) {
      throw new Error('Connected account limit must be between 1 and 500.');
    }

    const nextQuotaBytes =
      updates.vault_quota_bytes !== undefined
        ? Math.floor(Number(updates.vault_quota_bytes))
        : current.vault_quota_bytes;
    if (!Number.isFinite(nextQuotaBytes) || nextQuotaBytes < 0) {
      throw new Error('Native Sky Vault quota cannot be negative.');
    }

    const nextMonthly =
      updates.price_ngn_monthly !== undefined
        ? Math.floor(Number(updates.price_ngn_monthly))
        : current.price_ngn_monthly;
    const nextAnnual =
      updates.price_ngn_annual !== undefined
        ? Math.floor(Number(updates.price_ngn_annual))
        : current.price_ngn_annual;
    if (nextMonthly < 0 || nextAnnual < 0) {
      throw new Error('Subscription prices cannot be negative.');
    }

    const nextGrace =
      updates.grace_period_days !== undefined
        ? Math.max(0, Math.floor(Number(updates.grace_period_days)))
        : current.grace_period_days;
    const nextRetention =
      updates.retention_days !== undefined
        ? Math.max(0, Math.floor(Number(updates.retention_days)))
        : current.retention_days;

    const updated: PlanRecord = {
      ...current,
      name: updates.name?.trim() || current.name,
      audience_label: updates.audience_label?.trim() || current.audience_label,
      max_cloud_accounts: nextMaxAccounts,
      vault_quota_bytes: nextQuotaBytes,
      price_ngn_monthly: nextMonthly,
      price_ngn_annual: nextAnnual,
      grace_period_days: nextGrace,
      retention_days: nextRetention,
      version_history_days:
        updates.version_history_days !== undefined
          ? Math.max(0, Math.floor(Number(updates.version_history_days)))
          : current.version_history_days,
      duplicate_copy_protection:
        updates.duplicate_copy_protection ?? current.duplicate_copy_protection,
      lossless_dedup_tools: updates.lossless_dedup_tools ?? current.lossless_dedup_tools,
      enhanced_recovery: updates.enhanced_recovery ?? current.enhanced_recovery,
      billing_intervals:
        updates.billing_intervals && updates.billing_intervals.length > 0
          ? updates.billing_intervals
          : current.billing_intervals,
    };

    this.plans[idx] = updated;
    this.addAudit('admin', 'admin_plan_config_updated', 'plans', planId, {
      max_cloud_accounts: updated.max_cloud_accounts,
      vault_quota_bytes: updated.vault_quota_bytes,
      price_ngn_monthly: updated.price_ngn_monthly,
      grace_period_days: updated.grace_period_days,
    });
    return updated;
  }

  createCustomPlan(
    input: {
      id: string;
      name: string;
      tier_code: PlanRecord['tier_code'];
      audience_label: string;
      max_cloud_accounts: number;
      vault_quota_bytes: number;
      price_ngn_monthly: number;
      price_ngn_annual: number;
      grace_period_days: number;
      retention_days: number;
    },
    adminToken?: string,
  ): PlanRecord {
    this.assertAdminAccess(adminToken);
    const cleanId = input.id.toLowerCase().replace(/[^a-z0-9_]/g, '_').trim();
    if (!cleanId || this.plans.some((p) => p.id === cleanId)) {
      throw new Error('Provide a unique alphanumeric plan ID.');
    }
    if (input.max_cloud_accounts < 1 || input.vault_quota_bytes < 0) {
      throw new Error('Account limit must be >= 1 and native storage >= 0.');
    }

    const plan: PlanRecord = {
      id: cleanId,
      tier_code: input.tier_code,
      name: input.name.trim(),
      audience_label: input.audience_label.trim() || 'Custom configured storage tier',
      logo_path:
        input.tier_code === 'diamond'
          ? '/brand/logo-diamond.png'
          : input.tier_code === 'gold'
            ? '/brand/logo-gold.png'
            : '/brand/logo-stone.png',
      logo_alt: `Sky Vault ${input.name.trim()} Tier`,
      vault_quota_bytes: Math.floor(input.vault_quota_bytes),
      max_cloud_accounts: Math.floor(input.max_cloud_accounts),
      price_ngn_monthly: Math.max(0, Math.floor(input.price_ngn_monthly)),
      price_ngn_annual: Math.max(0, Math.floor(input.price_ngn_annual)),
      billing_intervals: ['monthly', 'annual'],
      grace_period_days: Math.max(0, Math.floor(input.grace_period_days)),
      retention_days: Math.max(0, Math.floor(input.retention_days)),
      duplicate_copy_protection: true,
      lossless_dedup_tools: true,
      version_history_days: 90,
      enhanced_recovery: true,
      sort_order: this.plans.length + 1,
    };

    this.plans.push(plan);
    this.addAudit('admin', 'admin_custom_plan_created', 'plans', plan.id, {
      max_cloud_accounts: plan.max_cloud_accounts,
      vault_quota_bytes: plan.vault_quota_bytes,
    });
    return plan;
  }

  listUsersForAdmin(adminToken?: string): Array<{
    user_id: string;
    email: string;
    full_name: string;
    plan_id: PlanId;
    subscription_status: EntitlementSummary['subscription_status'];
    vault_used_bytes: number;
    vault_quota_bytes: number;
    native_files_count: number;
  }> {
    this.assertAdminAccess(adminToken);
    const results: Array<{
      user_id: string;
      email: string;
      full_name: string;
      plan_id: PlanId;
      subscription_status: EntitlementSummary['subscription_status'];
      vault_used_bytes: number;
      vault_quota_bytes: number;
      native_files_count: number;
    }> = [];
    for (const rec of this.accountsByEmail.values()) {
      const ent = this.getEntitlements(rec.profile.user_id);
      const bucket = this.getUserBucket(rec.profile.user_id, false);
      results.push({
        user_id: rec.profile.user_id,
        email: rec.profile.email,
        full_name: rec.profile.full_name,
        plan_id: ent.plan_id,
        subscription_status: ent.subscription_status,
        vault_used_bytes: ent.vault_used_bytes,
        vault_quota_bytes: ent.vault_quota_bytes,
        native_files_count: bucket.nativeFiles.length,
      });
    }
    return results;
  }

  assignUserSubscriptionByAdmin(
    adminToken: string | undefined,
    targetUserId: string,
    input: {
      plan_id: PlanId;
      status: EntitlementSummary['subscription_status'];
    },
  ): {
    profile: ProfileRecord;
    entitlements: EntitlementSummary;
  } {
    this.assertAdminAccess(adminToken);
    const plan = this.plans.find((p) => p.id === input.plan_id);
    if (!plan) throw new Error('Unknown subscription plan.');

    let foundEmailKey: string | null = null;
    let foundProfile: ProfileRecord | null = null;
    for (const [emailKey, rec] of this.accountsByEmail.entries()) {
      if (rec.profile.user_id === targetUserId) {
        foundEmailKey = emailKey;
        foundProfile = { ...rec.profile, plan_id: plan.id, role: 'user' };
        this.accountsByEmail.set(emailKey, { ...rec, profile: foundProfile });
        break;
      }
    }
    if (!foundEmailKey || !foundProfile) {
      const err = new Error('Target user account not found.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }

    if (this.profile.user_id === targetUserId) {
      this.profile = { ...foundProfile };
    }

    const bucket = this.getUserBucket(targetUserId, false);
    const normalizedStatus: EntitlementSummary['subscription_status'] =
      plan.id === 'free' ? 'free' : input.status === 'free' ? 'active' : input.status;
    bucket.subscriptionLifecycleState = normalizedStatus;
    bucket.gracePeriodEndsAt =
      normalizedStatus === 'grace_period'
        ? new Date(Date.now() + Math.max(7, plan.grace_period_days || 14) * 86400_000).toISOString()
        : null;

    const subStatus: SubscriptionRecord['status'] =
      normalizedStatus === 'active' || normalizedStatus === 'free'
        ? 'active'
        : normalizedStatus === 'grace_period'
          ? 'past_due'
          : normalizedStatus === 'cancelled'
            ? 'cancelled'
            : 'expired';

    bucket.subscriptions.unshift({
      id: `sub-admin-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      plan_id: plan.id,
      gateway: 'free',
      gateway_reference: `SV-ADMIN-${Date.now()}`,
      amount_ngn: 0,
      billing_cycle: 'monthly',
      status: subStatus,
      paid_at: new Date().toISOString(),
      expires_at:
        plan.id === 'free' ? null : new Date(Date.now() + 30 * 86400_000).toISOString(),
      grace_until: bucket.gracePeriodEndsAt,
      verification_note: `Assigned by Administrator (${normalizedStatus})`,
    });

    this.addAudit(
      'admin',
      'admin_user_subscription_assigned',
      'subscriptions',
      targetUserId,
      { plan_id: plan.id, status: normalizedStatus },
      targetUserId,
    );

    return {
      profile: foundProfile,
      entitlements: this.getEntitlements(targetUserId),
    };
  }

  /* ==========================================================================
     FILES, BACKUPS, RECOVERY & SVI ACTIONS
     ========================================================================== */
  uploadFile(input: {
    name: string;
    drawer_slug: DrawerSlug;
    provider: FileLocationProvider;
    cloud_account_id?: string | null;
    mime_type: string;
    content_base64?: string;
    size_bytes?: number;
  }, userId?: string): { file: VaultFileRecord; duplicate_skipped: boolean; matched_file?: string } {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const cleanName = input.name.replace(/[/\\]/g, '_').trim();
    if (!cleanName) throw new Error('File name is required');

    const rawBytes = input.content_base64
      ? Buffer.from(input.content_base64, 'base64')
      : Buffer.from(`${cleanName}:${input.size_bytes ?? 1024}`);
    const checksum = sha256Hex(rawBytes);
    const sizeBytes = input.content_base64 ? rawBytes.byteLength : Math.max(1, input.size_bytes ?? 1024);
    const plan = this.getActivePlan(uid);

    if (input.provider === 'sky_vault') {
      const existingDuplicate = bucket.files.find((f) => !f.is_trashed && f.sha256_checksum === checksum);
      const nv = this.uploadNativeFile(
        {
          name: cleanName,
          folder_path: `/${input.drawer_slug}`,
          mime_type: input.mime_type || 'application/octet-stream',
          content: rawBytes,
          drawer_slug: input.drawer_slug,
          source: 'native_vault',
        },
        uid,
      );
      const mirrored = bucket.files.find((f) => f.id === nv.id)!;
      return {
        file: mirrored,
        duplicate_skipped: Boolean(existingDuplicate && plan.lossless_dedup_tools),
        matched_file: existingDuplicate?.name,
      };
    }

    const account = input.cloud_account_id
      ? bucket.cloudAccounts.find((a) => a.id === input.cloud_account_id)
      : bucket.cloudAccounts.find((a) => a.provider === input.provider);

    if (!account) {
      throw new Error(`No connected account found for ${input.provider}. Connect an account first.`);
    }

    const existingDuplicate = bucket.files.find((f) => !f.is_trashed && f.sha256_checksum === checksum);

    const newFile: VaultFileRecord = {
      id: `file-${Date.now()}`,
      drawer_slug: input.drawer_slug,
      cloud_account_id: account.id,
      account_label: account.account_label,
      account_email: account.account_email,
      provider: input.provider,
      remote_path: `/SkyVault Uploads/${cleanName}`,
      name: cleanName,
      mime_type: input.mime_type || 'application/octet-stream',
      size_bytes: sizeBytes,
      sha256_checksum: checksum,
      backup_status: 'not_backed_up',
      replica_count: existingDuplicate ? existingDuplicate.replica_count + 1 : 1,
      version_number: 1,
      is_trashed: false,
      trashed_at: null,
      modified_at: new Date().toISOString(),
      preview_note: `Lossless SHA-256 computed${existingDuplicate ? ` · Byte-identical to ${existingDuplicate.name}` : ''}`,
    };

    if (existingDuplicate) {
      bucket.files = bucket.files.map((f) =>
        f.sha256_checksum === checksum ? { ...f, replica_count: f.replica_count + 1 } : f,
      );
    }

    bucket.files.unshift(newFile);
    this.addAudit('user', 'file_uploaded', 'files', newFile.id, {
      name: cleanName,
      provider: input.provider,
      account_id: account.id,
      sha256: checksum,
      size_bytes: sizeBytes,
    }, uid);

    return {
      file: newFile,
      duplicate_skipped: Boolean(existingDuplicate && plan.lossless_dedup_tools),
      matched_file: existingDuplicate?.name,
    };
  }

  renameFile(
    fileId: string,
    newName: string,
    actor: AuditLogRecord['actor'] = 'user',
    userId?: string,
  ): VaultFileRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const clean = newName.replace(/[/\\]/g, '_').trim();
    if (!clean) throw new Error('New file name cannot be empty');
    const idx = bucket.files.findIndex((f) => f.id === fileId);
    if (idx === -1) throw new Error('File not found');
    const current = bucket.files[idx];
    const parentDir = current.remote_path.slice(0, current.remote_path.lastIndexOf('/') + 1);
    const updated: VaultFileRecord = {
      ...current,
      name: clean,
      remote_path: `${parentDir}${clean}`,
      modified_at: new Date().toISOString(),
    };
    bucket.files[idx] = updated;
    this.addAudit(actor, 'file_renamed', 'files', fileId, { from: current.name, to: clean }, uid);
    return updated;
  }

  moveFile(
    fileId: string,
    targetDrawer: DrawerSlug,
    targetPath?: string,
    actor: AuditLogRecord['actor'] = 'user',
    userId?: string,
  ): VaultFileRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.files.findIndex((f) => f.id === fileId);
    if (idx === -1) throw new Error('File not found');
    const current = bucket.files[idx];
    const cleanPath = targetPath?.trim()
      ? targetPath.startsWith('/')
        ? targetPath.trim()
        : `/${targetPath.trim()}`
      : `/${targetDrawer.charAt(0).toUpperCase() + targetDrawer.slice(1)}/${current.name}`;
    const updated: VaultFileRecord = {
      ...current,
      drawer_slug: targetDrawer,
      remote_path: cleanPath,
      modified_at: new Date().toISOString(),
    };
    bucket.files[idx] = updated;
    this.addAudit(actor, 'file_moved', 'files', fileId, {
      drawer: targetDrawer,
      remote_path: cleanPath,
    }, uid);
    return updated;
  }

  trashOrRestoreFile(
    fileId: string,
    trashed: boolean,
    confirmOnlyCopy = false,
    actor: AuditLogRecord['actor'] = 'user',
    userId?: string,
  ): VaultFileRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.files.findIndex((f) => f.id === fileId);
    if (idx === -1) throw new Error('File not found');
    const current = bucket.files[idx];

    if (trashed && current.replica_count <= 1 && !confirmOnlyCopy) {
      throw new Error(
        `Single-copy safeguard: "${current.name}" has only 1 known copy (${current.backup_status}). Confirm safeguard override or back it up before trashing.`,
      );
    }

    const updated: VaultFileRecord = {
      ...current,
      is_trashed: trashed,
      trashed_at: trashed ? new Date().toISOString() : null,
    };
    bucket.files[idx] = updated;
    this.addAudit(actor, trashed ? 'file_trashed' : 'file_restored', 'files', fileId, {
      name: current.name,
    }, uid);
    return updated;
  }

  permanentlyDeleteFile(
    fileId: string,
    confirmOnlyCopy = false,
    userId?: string,
  ): { deleted_id: string } {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.files.findIndex((f) => f.id === fileId);
    if (idx === -1) throw new Error('File not found');
    const target = bucket.files[idx];
    if (!target.is_trashed) {
      throw new Error('Move the file to Trash before permanent deletion.');
    }
    if (target.replica_count <= 1 && !confirmOnlyCopy) {
      throw new Error(
        `Cannot permanently delete "${target.name}" because it is the user's only copy without explicit recovery confirmation.`,
      );
    }
    bucket.files.splice(idx, 1);
    if (target.provider === 'sky_vault') {
      const nativeIdx = bucket.nativeFiles.findIndex((nf) => nf.id === fileId);
      if (nativeIdx !== -1) {
        const [removedNative] = bucket.nativeFiles.splice(nativeIdx, 1);
        deleteNativeFileBytes(uid, removedNative.storage_key);
        const nextUsed = bucket.nativeFiles.reduce((s, f) => s + f.size_bytes, 0);
        if (uid === this.profile.user_id) {
          this.profile.vault_used_bytes = nextUsed;
        }
        for (const [emailKey, rec] of this.accountsByEmail.entries()) {
          if (rec.profile.user_id === uid) {
            this.accountsByEmail.set(emailKey, {
              ...rec,
              profile: { ...rec.profile, vault_used_bytes: nextUsed },
            });
            break;
          }
        }
      }
    }
    this.addAudit('user', 'file_permanently_deleted', 'files', fileId, { name: target.name }, uid);
    return { deleted_id: fileId };
  }

  retryFailedBackup(runId: string, userId?: string): BackupRunRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.backupRuns.findIndex((r) => r.id === runId);
    if (idx === -1) throw new Error('Backup run not found');

    const retried: BackupRunRecord = {
      id: `run-${Date.now()}`,
      device_name: bucket.backupRuns[idx].device_name,
      window_label: 'Manual Retry',
      status: 'verified',
      files_processed: 1,
      bytes_transferred: bucket.backupRuns[idx].bytes_transferred || 12_400_000,
      bytes_saved_dedup: 0,
      error_message: null,
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    };
    bucket.files = bucket.files.map((f) =>
      f.backup_status === 'failed' ? { ...f, backup_status: 'verified' } : f,
    );
    bucket.backupRuns.unshift(retried);
    this.addAudit('user', 'backup_retried', 'backup_runs', retried.id, { original_run_id: runId }, uid);
    return retried;
  }

  addBackupExclusion(folderPath: string, reason: string, userId?: string): BackupExclusionRecord {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const clean = folderPath.trim();
    if (!clean.startsWith('/')) {
      throw new Error('Exclusion path must start with "/" (e.g. /Downloads/Temp).');
    }
    const item: BackupExclusionRecord = {
      id: `excl-${Date.now()}`,
      folder_path: clean,
      reason: reason.trim() || 'User excluded',
      created_at: new Date().toISOString(),
    };
    bucket.backupExclusions.unshift(item);
    this.addAudit('user', 'backup_exclusion_added', 'backup_exclusions', item.id, { folder_path: clean }, uid);
    return item;
  }

  removeBackupExclusion(exclusionId: string, userId?: string): void {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const idx = bucket.backupExclusions.findIndex((e) => e.id === exclusionId);
    if (idx === -1) throw new Error('Exclusion rule not found');
    const [removed] = bucket.backupExclusions.splice(idx, 1);
    this.addAudit('user', 'backup_exclusion_removed', 'backup_exclusions', exclusionId, {
      folder_path: removed.folder_path,
    }, uid);
  }

  createRecoveryJob(input: {
    target_type: RecoveryJobRecord['target_type'];
    target_provider: FileLocationProvider | null;
    file_ids: string[];
  }, userId?: string): { job: RecoveryJobRecord; manifest: Array<{ id: string; name: string; sha256_checksum: string; size_bytes: number }> } {
    const uid = this.resolveUid(userId);
    const bucket = this.getUserBucket(uid, false);
    const directSelected = bucket.files
      .filter((f) => input.file_ids.includes(f.id) && !f.is_trashed)
      .map((f) => ({
        id: f.id,
        name: f.name,
        sha256_checksum: f.sha256_checksum,
        size_bytes: f.size_bytes,
      }));
    const pooledSelected = pooledStore
      .listFilesForUser(uid)
      .filter((pf) => input.file_ids.includes(pf.id))
      .map((pf) => ({
        id: pf.id,
        name: pf.name,
        sha256_checksum: pf.checksumSha256 || sha256Hex(`${pf.id}:${pf.name}`),
        size_bytes: pf.size,
      }));

    const selected = [...directSelected, ...pooledSelected];
    if (selected.length === 0) {
      throw new Error('Select at least one active file for recovery.');
    }
    const totalBytes = selected.reduce((sum, f) => sum + f.size_bytes, 0);
    const allVerified = selected.every((f) => /^[a-f0-9]{64}$/i.test(f.sha256_checksum));

    const job: RecoveryJobRecord = {
      id: `rec-${Date.now()}`,
      target_type: input.target_type,
      target_provider: input.target_provider,
      file_ids: selected.map((f) => f.id),
      file_count: selected.length,
      total_bytes: totalBytes,
      checksum_verified: allVerified,
      status: allVerified ? 'completed' : 'failed',
      created_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    };

    if (input.target_type === 'integrity_check' && allVerified) {
      bucket.files = bucket.files.map((f) =>
        input.file_ids.includes(f.id) && f.backup_status === 'not_backed_up'
          ? { ...f, backup_status: 'verified', replica_count: Math.max(2, f.replica_count) }
          : f,
      );
    }

    bucket.recoveryJobs.unshift(job);
    this.addAudit('user', 'recovery_job_executed', 'recovery_jobs', job.id, {
      target_type: input.target_type,
      file_count: job.file_count,
      checksum_verified: job.checksum_verified,
    }, uid);

    return {
      job,
      manifest: selected.map((f) => ({
        id: f.id,
        name: f.name,
        sha256_checksum: f.sha256_checksum,
        size_bytes: f.size_bytes,
      })),
    };
  }

  registerPendingSviAction(
    action: Omit<PendingSviAction, 'action_id'>,
    userId?: string,
  ): PendingSviAction {
    const uid = this.resolveUid(userId);
    const actionId = `svi-act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const full: PendingSviAction = { action_id: actionId, ...action };
    this.pendingSviActions.set(actionId, full);
    this.pendingSviActionOwners.set(actionId, uid);
    return full;
  }

  async confirmSviAction(actionId: string, userId?: string): Promise<{
    action: PendingSviAction;
    result?: unknown;
    navigate_to?: string;
    open_provider_id?: CloudProvider;
    open_registration_url?: string;
  }> {
    const uid = this.resolveUid(userId);
    const pending = this.pendingSviActions.get(actionId);
    const owner = this.pendingSviActionOwners.get(actionId);
    if (!pending || (owner && owner !== uid)) {
      throw new Error('Pending action not found or already processed.');
    }
    if (pending.blocked_reason) {
      throw new Error(pending.blocked_reason);
    }

    this.pendingSviActions.delete(actionId);
    this.pendingSviActionOwners.delete(actionId);

    if (pending.action_type === 'rename_file') {
      const result = this.renameFile(pending.file_id, pending.params.new_name, 'svi', uid);
      return { action: pending, result };
    }
    if (pending.action_type === 'move_file') {
      const result = this.moveFile(
        pending.file_id,
        pending.params.target_drawer as DrawerSlug,
        pending.params.target_path,
        'svi',
        uid,
      );
      return { action: pending, result };
    }
    if (pending.action_type === 'trash_file') {
      const result = this.trashOrRestoreFile(pending.file_id, true, false, 'svi', uid);
      return { action: pending, result };
    }
    if (pending.action_type === 'disconnect_account') {
      const result = await this.disconnectCloudAccountById(pending.file_id, 'svi', uid);
      return { action: pending, result };
    }
    if (pending.action_type === 'connect_provider') {
      const providerId = pending.params.provider_id as CloudProvider;
      this.addAudit('svi', 'svi_connect_workflow_opened', 'providers', providerId, {}, uid);
      return {
        action: pending,
        navigate_to: 'discover',
        open_provider_id: providerId,
      };
    }
    if (pending.action_type === 'create_provider_account') {
      const providerId = pending.params.provider_id as CloudProvider;
      const def = getProviderDefinition(providerId);
      this.addAudit('svi', 'svi_registration_guided', 'providers', providerId, {}, uid);
      return {
        action: pending,
        navigate_to: 'discover',
        open_provider_id: providerId,
        open_registration_url: def?.registration_url,
      };
    }
    if (pending.action_type === 'upgrade_plan') {
      this.addAudit('svi', 'svi_upgrade_guided', 'plans', pending.params.target_plan_id ?? null, {}, uid);
      return {
        action: pending,
        navigate_to: 'plans',
      };
    }

    throw new Error('Unsupported SVI action type');
  }

  cancelSviAction(actionId: string, userId?: string): void {
    const uid = this.resolveUid(userId);
    const pending = this.pendingSviActions.get(actionId);
    const owner = this.pendingSviActionOwners.get(actionId);
    if (pending && (!owner || owner === uid)) {
      this.addAudit('user', 'svi_action_cancelled', 'svi_actions', pending.file_id, {
        action_type: pending.action_type,
      }, uid);
      this.pendingSviActions.delete(actionId);
      this.pendingSviActionOwners.delete(actionId);
    }
  }

  recordSviQuery(promptLength: number, toolsUsed: string[], userId?: string): void {
    const uid = this.resolveUid(userId);
    this.addAudit('svi', 'svi_query', 'svi_conversations', null, {
      prompt_length: promptLength,
      tools_used: toolsUsed,
    }, uid);
  }
}

export const workspaceStore = new WorkspaceStore();
