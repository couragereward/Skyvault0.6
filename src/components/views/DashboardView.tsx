import {
  AlertTriangle,
  ArrowUpRight,
  Bookmark,
  Check,
  Compass,
  FolderKanban,
  HardDrive,
  HardDriveDownload,
  History,
  Link2,
  Plus,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { PooledStatePayload } from '../../hooks/useWorkspace';
import {
  DRAWER_LABELS,
  PROVIDER_LABELS,
  formatBytes,
  formatDateTime,
  resolvePooledDisplayName,
} from '../../lib/constants';
import type {
  AppSectionId,
  CloudProvider,
  DashboardSavedItem,
  UserDashboardDataRecord,
  WorkspacePayload,
} from '../../types/skyvault';
import type { NavSection } from '../AppShell';
import { ProviderLogo } from '../ProviderLogo';
import { StatusBadge } from '../StatusBadge';

interface DashboardViewProps {
  workspace: WorkspacePayload;
  pooledState: PooledStatePayload | null;
  onNavigate: (section: NavSection) => void;
  onConnectProvider?: (providerId?: CloudProvider) => void;
  onQuickUpload: () => void;
  onUpdateDashboardData?: (
    payload: Partial<
      Pick<
        UserDashboardDataRecord,
        'workspace_title' | 'dashboard_note' | 'pinned_sections' | 'saved_items'
      >
    >,
  ) => Promise<unknown>;
}

const SECTION_SHORTCUT_LABELS: Array<{ id: AppSectionId; label: string }> = [
  { id: 'discover', label: 'Discover Storage' },
  { id: 'accounts', label: 'Cloud Accounts' },
  { id: 'drawers', label: 'Storage Drawers' },
  { id: 'native_vault', label: 'My Sky Vault' },
  { id: 'device_backup', label: 'Device Backup' },
  { id: 'recovery', label: 'Recovery Centre' },
  { id: 'plans', label: 'Plans & Billing' },
  { id: 'settings', label: 'Settings' },
];

export function DashboardView({
  workspace,
  pooledState,
  onNavigate,
  onConnectProvider,
  onQuickUpload,
  onUpdateDashboardData,
}: DashboardViewProps) {
  const { entitlements, native_storage, feature_flags } = workspace;
  const storageEnabled = feature_flags.storage_integrations_enabled === true;
  const dashboardData = workspace.user_dashboard_data;

  const [workspaceTitle, setWorkspaceTitle] = useState(
    dashboardData?.workspace_title ?? 'My Sky Vault Workspace',
  );
  const [dashboardNote, setDashboardNote] = useState(dashboardData?.dashboard_note ?? '');
  const [pinnedSections, setPinnedSections] = useState<AppSectionId[]>(
    dashboardData?.pinned_sections ?? ['discover', 'plans', 'settings'],
  );
  const [savedItems, setSavedItems] = useState<DashboardSavedItem[]>(
    dashboardData?.saved_items ?? [],
  );
  const [newItemLabel, setNewItemLabel] = useState('');
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const [dashboardFeedback, setDashboardFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!dashboardData) return;
    setWorkspaceTitle(dashboardData.workspace_title);
    setDashboardNote(dashboardData.dashboard_note);
    setPinnedSections(dashboardData.pinned_sections);
    setSavedItems(dashboardData.saved_items);
  }, [dashboardData]);

  async function saveDashboardPatch(
    patch: Partial<
      Pick<
        UserDashboardDataRecord,
        'workspace_title' | 'dashboard_note' | 'pinned_sections' | 'saved_items'
      >
    >,
    successMsg?: string,
  ) {
    if (!onUpdateDashboardData) return;
    setDashboardBusy(true);
    setDashboardFeedback(null);
    try {
      await onUpdateDashboardData(patch);
      if (successMsg) {
        setDashboardFeedback({ tone: 'success', text: successMsg });
      }
    } catch (err) {
      setDashboardFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to save dashboard data',
      });
    } finally {
      setDashboardBusy(false);
    }
  }

  async function handleTogglePin(sectionId: AppSectionId) {
    const next = pinnedSections.includes(sectionId)
      ? pinnedSections.filter((s) => s !== sectionId)
      : [...pinnedSections, sectionId];
    setPinnedSections(next);
    await saveDashboardPatch({ pinned_sections: next });
  }

  async function handleAddSavedItem(e: React.FormEvent) {
    e.preventDefault();
    const title = newItemLabel.trim();
    if (!title) return;
    const item: DashboardSavedItem = {
      id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title,
      category: 'checklist',
      completed: false,
      created_at: new Date().toISOString(),
    };
    const next = [item, ...savedItems];
    setSavedItems(next);
    setNewItemLabel('');
    await saveDashboardPatch({ saved_items: next }, 'Added checklist item to your dashboard.');
  }

  async function handleToggleSavedItem(itemId: string) {
    const next = savedItems.map((it) =>
      it.id === itemId ? { ...it, completed: !it.completed } : it,
    );
    setSavedItems(next);
    await saveDashboardPatch({ saved_items: next });
  }

  async function handleRemoveSavedItem(itemId: string) {
    const next = savedItems.filter((it) => it.id !== itemId);
    setSavedItems(next);
    await saveDashboardPatch({ saved_items: next });
  }
  const pooledAccounts = pooledState?.accounts ?? [];
  const pooledFiles = pooledState?.files ?? [];
  const pooledSummary = pooledState?.summary;

  const totalPoolQuota = pooledSummary?.totalQuotaBytes ?? 0;
  const totalPoolUsed = pooledSummary?.totalUsedBytes ?? 0;
  const totalPoolFree = pooledSummary?.totalFreeBytes ?? 0;
  const activePooledCount = pooledSummary?.activeAccountCount ?? 0;

  const activeVaultFiles = workspace.files.filter((f) => !f.is_trashed);
  const combinedFileCount = pooledFiles.length + activeVaultFiles.length;
  const verifiedCount =
    pooledFiles.filter((f) => f.status === 'active').length +
    activeVaultFiles.filter((f) => f.backup_status === 'verified').length;

  const warnings = [
    ...(entitlements.limit_exceeded
      ? [
          {
            id: 'limit-exceeded',
            title: `Connected Account Limit Exceeded (${entitlements.connected_accounts_count} / ${entitlements.max_cloud_accounts})`,
            detail: `Your ${entitlements.plan_name} plan permits ${entitlements.max_cloud_accounts} connected accounts. Existing accounts remain accessible, and adding new accounts is paused until you upgrade or disconnect ${entitlements.excess_account_count} account(s).`,
            tone: 'warning' as const,
            actionLabel: 'Manage / Upgrade',
            target: 'plans' as NavSection,
          },
        ]
      : []),
    ...pooledAccounts
      .filter((a) => a.status === 'full' || a.status === 'error' || a.status === 'unavailable')
      .map((a) => ({
        id: a.id,
        title: `${resolvePooledDisplayName(a.provider, a.preset)} (${a.label})`,
        detail:
          a.statusMessage ||
          (a.status === 'full'
            ? 'Account quota reached; new uploads automatically overflow to the next account.'
            : 'Connection check requires attention.'),
        tone: a.status === 'full' ? ('warning' as const) : ('error' as const),
        actionLabel: 'Manage Account',
        target: 'accounts' as NavSection,
      })),
    ...workspace.backup_runs
      .filter((r) => r.status === 'failed')
      .map((r) => ({
        id: r.id,
        title: `Failed Backup · ${r.device_name}`,
        detail: r.error_message || 'Backup verification failed.',
        tone: 'error' as const,
        actionLabel: 'Inspect Backups',
        target: 'backups' as NavSection,
      })),
  ];

  const recentPooled = [...pooledFiles]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 6);

  return (
    <div className="space-y-6">
      {/* Top Separated KPI Cards: Unified Pooled Drive vs My Sky Vault Storage */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 sv-hero-card rounded-xl p-5 flex flex-col justify-between gap-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs font-medium text-[var(--sv-text-secondary)]">
                Unified Pooled Cloud Drive ({entitlements.connected_accounts_count} / {entitlements.max_cloud_accounts} Accounts)
              </p>
              <div className="mt-1 flex flex-wrap items-baseline gap-3">
                <span className="text-2xl sm:text-3xl font-bold font-display tabular-nums text-[var(--sv-heading)]">
                  {formatBytes(totalPoolFree)} free
                </span>
                <span className="text-sm text-[var(--sv-text-secondary)] tabular-nums">
                  {formatBytes(totalPoolUsed)} used of {formatBytes(totalPoolQuota)} across{' '}
                  {activePooledCount} active pooled account(s)
                </span>
              </div>
            </div>
            <StatusBadge
              tone={warnings.some((w) => w.tone === 'error') ? 'warning' : 'success'}
              label={`${verifiedCount} of ${combinedFileCount} files verified`}
            />
          </div>

          <p className="text-xs text-[var(--sv-text-secondary)]">
            {storageEnabled
              ? 'Unified storage pool active across your connected drives.'
              : 'Initial launch: external storage integrations, file uploads, and device backups are coming soon. Your personal Sky Vault dashboard, profile, and preferences are active and saved to your account.'}
          </p>

          {/* Quick Actions */}
          <div className="flex flex-wrap gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => onNavigate('discover')}
              className="sv-primary-btn inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold whitespace-nowrap"
            >
              <Compass className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Discover Storage (Coming Soon)</span>
            </button>
            <button
              type="button"
              disabled={!storageEnabled}
              onClick={onQuickUpload}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)] transition-colors whitespace-nowrap disabled:opacity-55 disabled:cursor-not-allowed"
            >
              <Upload className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
              <span>{storageEnabled ? 'Upload File' : 'Upload (Coming Soon)'}</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('drawers')}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)] transition-colors whitespace-nowrap"
            >
              <FolderKanban className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
              <span>View Drawers</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('recovery')}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)] transition-colors whitespace-nowrap"
            >
              <HardDriveDownload className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
              <span>Recovery Centre</span>
            </button>
          </div>
        </div>

        {/* Native Sky Vault Storage Card (Strictly Separate) */}
        <div className="lg:col-span-5 sv-card rounded-xl p-5 flex flex-col justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ProviderLogo provider="sky_vault" size="sm" />
                <span className="text-xs font-semibold text-[var(--sv-heading)]">
                  My Sky Vault Storage (Native)
                </span>
              </div>
              <span className="text-xs font-semibold text-[var(--sv-accent-link)]">
                {entitlements.plan_name} Plan
              </span>
            </div>

            <div className="text-2xl font-bold font-display tabular-nums text-[var(--sv-heading)]">
              {native_storage.total_quota_bytes > 0
                ? `${formatBytes(native_storage.used_bytes)} / ${formatBytes(native_storage.total_quota_bytes)}`
                : entitlements.has_native_vault_access
                  ? formatBytes(native_storage.used_bytes)
                  : '0 GB Included'}
            </div>

            <p className="text-xs text-[var(--sv-text-secondary)]">
              {entitlements.has_native_vault_access
                ? 'Dedicated native lossless Sky Vault storage compartment — completely independent of your free linked accounts.'
                : `Free plan includes up to ${entitlements.max_cloud_accounts} external connected accounts and 0 GB native storage. Upgrade for 100 GB or 500 GB native Sky Vault storage.`}
            </p>
          </div>

          {native_storage.total_quota_bytes > 0 ? (
            <div className="space-y-2">
              <div className="h-2 w-full rounded-full bg-[var(--sv-input-bg)] overflow-hidden">
                <div
                  className={`h-full ${
                    native_storage.over_quota ? 'bg-[var(--sv-error-fill)]' : 'bg-[var(--sv-accent)]'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(2, native_storage.usage_percent))}%` }}
                />
              </div>
              <div className="flex justify-between text-xs text-[var(--sv-text-secondary)] tabular-nums">
                <span>{formatBytes(native_storage.remaining_bytes)} remaining</span>
                <button
                  type="button"
                  onClick={() => onNavigate('native_vault')}
                  className="text-[var(--sv-accent-link)] font-semibold hover:underline"
                >
                  Open My Sky Vault →
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onNavigate('plans')}
                className="sv-primary-btn inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold"
              >
                <span>Unlock 100 GB & 500 GB Plans</span>
                <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate('native_vault')}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)]"
              >
                <HardDrive className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
                <span>Inspect Vault</span>
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Personal Dashboard Workspace (Saved in Supabase user_dashboard_data) */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void saveDashboardPatch(
              {
                workspace_title: workspaceTitle.trim() || 'My Sky Vault Workspace',
                dashboard_note: dashboardNote,
              },
              'Workspace title and personal notes saved.',
            );
          }}
          className="lg:col-span-7 sv-card rounded-xl p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bookmark className="w-4 h-4 text-[var(--sv-accent-link)]" aria-hidden="true" />
              <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
                Personal Dashboard Workspace
              </h2>
            </div>
            <StatusBadge
              compact
              tone={workspace.mode === 'supabase' ? 'success' : 'neutral'}
              label={workspace.mode === 'supabase' ? 'Synced to Account' : 'Session Workspace'}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 text-xs">
            <div>
              <label htmlFor="dashboard-workspace-title" className="block font-medium mb-1">
                Workspace Title
              </label>
              <input
                id="dashboard-workspace-title"
                type="text"
                maxLength={120}
                value={workspaceTitle}
                onChange={(e) => setWorkspaceTitle(e.target.value)}
                placeholder="My Sky Vault Workspace"
                className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
              />
            </div>

            <div>
              <label htmlFor="dashboard-personal-note" className="block font-medium mb-1">
                Personal Vault Notes
              </label>
              <textarea
                id="dashboard-personal-note"
                rows={3}
                maxLength={4000}
                value={dashboardNote}
                onChange={(e) => setDashboardNote(e.target.value)}
                placeholder="Record storage plans, backup priorities, or personal reminders..."
                className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
              />
            </div>
          </div>

          <div className="space-y-2 pt-1 border-t border-[var(--sv-border)]">
            <div className="text-xs font-medium text-[var(--sv-heading)]">
              Pinned Navigation Shortcuts
            </div>
            <div className="flex flex-wrap gap-1.5">
              {SECTION_SHORTCUT_LABELS.map((item) => {
                const pinned = pinnedSections.includes(item.id);
                return (
                  <div
                    key={item.id}
                    className={`inline-flex items-center rounded-lg border text-xs overflow-hidden ${
                      pinned
                        ? 'border-[var(--sv-accent)] bg-[var(--sv-selected-bg)] text-[var(--sv-heading)]'
                        : 'border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text-secondary)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onNavigate(item.id)}
                      className="px-2.5 py-1.5 font-medium hover:underline"
                    >
                      {item.label}
                    </button>
                    <button
                      type="button"
                      disabled={dashboardBusy}
                      onClick={() => void handleTogglePin(item.id)}
                      aria-label={pinned ? `Unpin ${item.label}` : `Pin ${item.label}`}
                      className="px-2 py-1.5 border-l border-[var(--sv-border)] text-[11px] font-semibold hover:bg-[var(--sv-surface-muted)]"
                    >
                      {pinned ? 'Pinned' : '+ Pin'}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {dashboardFeedback && (
            <div
              role="status"
              className={`rounded-lg border px-3 py-2 text-xs font-medium ${
                dashboardFeedback.tone === 'success'
                  ? 'border-[var(--sv-success-fill)]/30 bg-[var(--sv-success-bg)] text-[var(--sv-success)]'
                  : 'border-[var(--sv-error-fill)]/30 bg-[var(--sv-error-bg)] text-[var(--sv-error)]'
              }`}
            >
              {dashboardFeedback.text}
            </div>
          )}

          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] text-[var(--sv-text-secondary)]">
              Persists across sign-out & browser reloads
            </span>
            <button
              type="submit"
              disabled={dashboardBusy}
              className="sv-primary-btn inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{dashboardBusy ? 'Saving...' : 'Save Workspace'}</span>
            </button>
          </div>
        </form>

        <div className="lg:col-span-5 sv-card rounded-xl p-5 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold font-display text-[var(--sv-heading)]">
                Vault Readiness Checklist ({savedItems.length})
              </h3>
              <span className="text-[11px] text-[var(--sv-text-secondary)] tabular-nums">
                {savedItems.filter((i) => i.completed).length} done
              </span>
            </div>

            <form onSubmit={(e) => void handleAddSavedItem(e)} className="flex gap-2">
              <input
                type="text"
                maxLength={140}
                value={newItemLabel}
                onChange={(e) => setNewItemLabel(e.target.value)}
                placeholder="Add a personal checklist item..."
                aria-label="New dashboard checklist item"
                className="flex-1 px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-xs text-[var(--sv-text)]"
              />
              <button
                type="submit"
                disabled={dashboardBusy || !newItemLabel.trim()}
                className="sv-primary-btn inline-flex items-center gap-1 px-3 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Add</span>
              </button>
            </form>

            {savedItems.length === 0 ? (
              <p className="text-xs text-[var(--sv-text-secondary)] py-4">
                No checklist items saved yet. Add reminders or preparation tasks for your Sky Vault account above.
              </p>
            ) : (
              <div className="divide-y divide-[var(--sv-border)] max-h-[210px] overflow-y-auto">
                {savedItems.map((item) => (
                  <div key={item.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => void handleToggleSavedItem(item.id)}
                      className="flex items-center gap-2 text-left min-w-0 flex-1"
                    >
                      <span
                        className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                          item.completed
                            ? 'bg-[var(--sv-accent)] border-[var(--sv-accent)] text-[var(--sv-accent-text)]'
                            : 'border-[var(--sv-border)] bg-[var(--sv-input-bg)]'
                        }`}
                      >
                        {item.completed && <Check className="w-3 h-3" aria-hidden="true" />}
                      </span>
                      <span
                        className={`truncate ${
                          item.completed
                            ? 'line-through text-[var(--sv-text-secondary)]'
                            : 'text-[var(--sv-text)]'
                        }`}
                      >
                        {item.title}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveSavedItem(item.id)}
                      aria-label={`Remove ${item.title}`}
                      className="p-1 rounded text-[var(--sv-text-secondary)] hover:text-[var(--sv-error)]"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Warnings */}
      {warnings.length > 0 && (
        <section
          aria-label="Storage and connection warnings"
          className="sv-card rounded-xl p-5 space-y-3"
        >
          <div className="flex items-center gap-2 text-sm font-semibold font-display text-[var(--sv-heading)]">
            <AlertTriangle className="w-4 h-4 text-[var(--sv-warning)]" aria-hidden="true" />
            <span>Attention Required ({warnings.length})</span>
          </div>
          <div className="divide-y divide-[var(--sv-border)]">
            {warnings.map((w) => (
              <div
                key={w.id}
                className="py-3 first:pt-1 last:pb-0 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-[var(--sv-text)]">{w.title}</span>
                    <StatusBadge
                      compact
                      tone={w.tone}
                      label={w.tone === 'error' ? 'Action Required' : 'Warning'}
                    />
                  </div>
                  <p className="text-xs text-[var(--sv-text-secondary)]">{w.detail}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate(w.target)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)] transition-colors whitespace-nowrap"
                >
                  {w.actionLabel}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Linked Pooled Accounts Strip */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
            Pooled Storage Accounts ({entitlements.connected_accounts_count} / {entitlements.max_cloud_accounts} Slots Used)
          </h2>
          <div className="flex items-center gap-3 text-xs">
            <button
              type="button"
              onClick={() => onNavigate('discover')}
              className="font-semibold text-[var(--sv-accent-link)] hover:underline"
            >
              + Connect Account
            </button>
            <button
              type="button"
              onClick={() => onNavigate('accounts')}
              className="font-semibold text-[var(--sv-accent-link)] hover:underline"
            >
              Manage Pool
            </button>
          </div>
        </div>

        {pooledAccounts.length === 0 ? (
          <div className="sv-card rounded-xl p-6 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-[var(--sv-heading)]">
                Storage Integrations — Coming Soon
              </div>
              <p className="text-xs text-[var(--sv-text-secondary)]">
                External cloud storage providers (Google Drive, Dropbox, OneDrive, Box, S3, MEGA, WebDAV, SFTP) and file backup uploads are temporarily disabled for this initial launch.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="sv-primary-btn px-4 py-2 rounded-lg text-xs font-semibold"
              >
                Account Settings
              </button>
              <button
                type="button"
                onClick={() => onNavigate('discover')}
                className="px-4 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)]"
              >
                Preview Providers
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {pooledAccounts.map((acc) => {
              const isAwaitingCreds = acc.status === 'awaiting_credentials';
              const pct =
                acc.quotaBytes > 0
                  ? Math.min(100, Math.round((acc.usedBytes / acc.quotaBytes) * 100))
                  : 0;
              const tone =
                acc.status === 'active'
                  ? 'success'
                  : acc.status === 'full' || acc.status === 'disabled'
                    ? 'warning'
                    : isAwaitingCreds
                      ? 'neutral'
                      : 'error';
              const statusText = acc.status === 'active'
                ? 'Active'
                : acc.status === 'full'
                  ? 'Full'
                  : acc.status === 'disabled'
                    ? 'Paused'
                    : isAwaitingCreds
                      ? 'Not Connected'
                      : 'Error';
              const targetProviderId = (acc.preset ??
                (acc.provider === 's3' ? 'cloudflare_r2' : acc.provider)) as CloudProvider;
              return (
                <div key={acc.id} className="sv-card rounded-xl p-4 space-y-3 flex flex-col justify-between">
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <ProviderLogo provider={acc.preset ?? acc.provider} size="sm" />
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-[var(--sv-heading)] truncate">
                            #{acc.priority} · {acc.label}
                          </div>
                          <div className="text-xs text-[var(--sv-text-secondary)] truncate">
                            {resolvePooledDisplayName(acc.provider, acc.preset)}
                          </div>
                        </div>
                      </div>
                      <StatusBadge compact tone={tone} label={statusText} />
                    </div>

                    {isAwaitingCreds ? (
                      <div className="space-y-1.5">
                        <div className="h-2 w-full rounded-full bg-[var(--sv-input-bg)] overflow-hidden" />
                        <div className="text-xs text-[var(--sv-text-secondary)]">
                          {acc.suggestedQuotaHint
                            ? `Free tier estimate: ${acc.suggestedQuotaHint}`
                            : 'Ready to connect with your provider credentials.'}
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        <div className="h-2 w-full rounded-full bg-[var(--sv-input-bg)] overflow-hidden">
                          <div
                            className={`h-full ${
                              tone === 'error'
                                ? 'bg-[var(--sv-error-fill)]'
                                : tone === 'warning'
                                  ? 'bg-[var(--sv-warning-fill)]'
                                  : 'bg-[var(--sv-success-fill)]'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-xs text-[var(--sv-text-secondary)] tabular-nums">
                          <span>
                            {formatBytes(acc.usedBytes)} / {formatBytes(acc.quotaBytes)}
                          </span>
                          <span>{formatBytes(acc.freeBytes)} free</span>
                        </div>
                      </div>
                    )}
                  </div>

                  {isAwaitingCreds ? (
                    <div className="pt-2 border-t border-[var(--sv-border)] flex items-center justify-between gap-2">
                      <span className="text-xs text-[var(--sv-text-secondary)]">Slot ready</span>
                      <button
                        type="button"
                        onClick={() =>
                          onConnectProvider ? onConnectProvider(targetProviderId) : onNavigate('discover')
                        }
                        className="sv-primary-btn inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold"
                      >
                        <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Connect</span>
                      </button>
                    </div>
                  ) : (
                    <div className="text-xs text-[var(--sv-text-secondary)] flex items-center justify-between pt-2 border-t border-[var(--sv-border)]">
                      <span>Last sync</span>
                      <span className="tabular-nums">{formatDateTime(acc.lastSyncedAt)}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Recent Files + Recent Backup Activity */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-7 sv-card rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[var(--sv-border)] flex items-center justify-between">
            <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
              Recent Pooled & Vault Files
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('drawers')}
              className="text-xs font-semibold text-[var(--sv-accent-link)] hover:underline"
            >
              Open Drawers
            </button>
          </div>
          {recentPooled.length === 0 && activeVaultFiles.length === 0 ? (
            <div className="p-6 text-xs text-[var(--sv-text-secondary)]">
              No files uploaded yet. Use Upload File to store files seamlessly across your connected pool.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[var(--sv-border)] text-xs text-[var(--sv-text-secondary)]">
                    <th className="py-2.5 px-4 font-medium">File</th>
                    <th className="py-2.5 px-3 font-medium">Account</th>
                    <th className="py-2.5 px-3 font-medium text-right">Size</th>
                    <th className="py-2.5 px-4 font-medium text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--sv-border)] text-sm">
                  {recentPooled.map((file) => (
                    <tr key={file.id} className="hover:bg-[var(--sv-surface-muted)]/60">
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-[var(--sv-text)] truncate max-w-[210px]">
                          {file.name}
                        </div>
                        <div className="text-xs text-[var(--sv-text-secondary)] truncate max-w-[230px]">
                          {DRAWER_LABELS[file.drawerSlug]}
                          {file.relativePath ? ` · ${file.relativePath}` : ''}
                          {file.isChunked ? ` · ${file.chunkCount} chunks` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-xs text-[var(--sv-text-secondary)]">
                        <div className="text-[var(--sv-text)]">{file.accountLabel}</div>
                        {file.hasReplica && file.replicaAccountLabel && (
                          <div className="text-[11px]">Replica: {file.replicaAccountLabel}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-xs text-right tabular-nums text-[var(--sv-text)]">
                        {formatBytes(file.size)}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <StatusBadge
                          compact
                          tone={file.status === 'active' ? 'success' : 'warning'}
                          label={file.status === 'active' ? 'Verified' : 'Unavailable'}
                        />
                      </td>
                    </tr>
                  ))}
                  {recentPooled.length < 6 &&
                    activeVaultFiles.slice(0, 6 - recentPooled.length).map((file) => (
                      <tr key={file.id} className="hover:bg-[var(--sv-surface-muted)]/60">
                        <td className="py-2.5 px-4">
                          <div className="font-medium text-[var(--sv-text)] truncate max-w-[210px]">
                            {file.name}
                          </div>
                          <div className="text-xs text-[var(--sv-text-secondary)]">
                            {DRAWER_LABELS[file.drawer_slug]} · v{file.version_number}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-xs text-[var(--sv-text-secondary)]">
                          <div className="text-[var(--sv-text)]">
                            {file.account_label || PROVIDER_LABELS[file.provider]}
                          </div>
                          <div className="truncate max-w-[160px] font-mono">{file.remote_path}</div>
                        </td>
                        <td className="py-2.5 px-3 text-xs text-right tabular-nums text-[var(--sv-text)]">
                          {formatBytes(file.size_bytes)}
                        </td>
                        <td className="py-2.5 px-4 text-right">
                          <StatusBadge
                            compact
                            tone={file.backup_status === 'verified' ? 'success' : 'warning'}
                            label={file.backup_status === 'verified' ? 'Verified' : 'Check'}
                          />
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="xl:col-span-5 sv-card rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[var(--sv-border)] flex items-center justify-between">
            <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
              Recent Backup Activity
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('backups')}
              className="text-xs font-semibold text-[var(--sv-accent-link)] hover:underline inline-flex items-center gap-1"
            >
              <History className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Manage Backups</span>
            </button>
          </div>
          <div className="divide-y divide-[var(--sv-border)]">
            {workspace.backup_runs.length === 0 ? (
              <div className="p-6 text-xs text-[var(--sv-text-secondary)]">
                No backup runs recorded yet. Automatic Android companion backup windows (~08:00 AM & ~08:00 PM) appear here once active.
              </div>
            ) : (
              workspace.backup_runs.slice(0, 4).map((run) => {
                const tone =
                  run.status === 'verified'
                    ? 'success'
                    : run.status === 'failed'
                      ? 'error'
                      : 'warning';
                const label =
                  run.status === 'verified'
                    ? 'Backed up & verified'
                    : run.status === 'waiting_wifi'
                      ? 'Waiting for Wi-Fi'
                      : run.status === 'failed'
                        ? 'Failed'
                        : 'Running';
                return (
                  <div key={run.id} className="p-4 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-[var(--sv-text)] truncate">
                        {run.device_name}
                      </span>
                      <StatusBadge compact tone={tone} label={label} />
                    </div>
                    <div className="text-xs text-[var(--sv-text-secondary)] flex items-center justify-between tabular-nums">
                      <span>
                        {run.window_label} · {run.files_processed} files
                      </span>
                      <span>{formatDateTime(run.started_at)}</span>
                    </div>
                    {run.error_message && (
                      <p
                        className={`text-xs ${
                          run.status === 'failed'
                            ? 'text-[var(--sv-error)]'
                            : 'text-[var(--sv-warning)]'
                        }`}
                      >
                        {run.error_message}
                      </p>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
