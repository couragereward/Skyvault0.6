import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Clock,
  Laptop,
  Lock,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { PooledStatePayload } from '../../hooks/useWorkspace';
import { CAPABILITY_LABELS, CATEGORY_LABELS, formatBytes } from '../../lib/constants';
import type {
  ActiveCloudProvider,
  CloudProvider,
  ProviderCategory,
  StorageProviderDefinition,
  WorkspacePayload,
} from '../../types/skyvault';
import type { NavSection } from '../AppShell';
import { ProviderLogo } from '../ProviderLogo';
import { StatusBadge } from '../StatusBadge';

const RECENT_PROVIDERS_KEY = 'skyvault.recent_providers';
const UNAVAILABLE_MESSAGE =
  'Storage integrations are not available yet (Coming soon). External providers including Google Drive, Dropbox, OneDrive, Box, and S3 object storage are temporarily disabled for this initial launch.';

const SEARCH_SUGGESTIONS = [
  'Google Drive',
  'Dropbox',
  'OneDrive',
  'Box',
  'Cloudflare R2',
  'Backblaze B2',
  'Storj DCS',
  'Tigris Data',
  'MEGA',
  'WebDAV',
  'SFTP',
];

interface DiscoverStorageViewProps {
  workspace: WorkspacePayload;
  pooledState: PooledStatePayload | null;
  focusedProviderId?: CloudProvider | null;
  onConsumeFocusedProvider?: () => void;
  onNavigate: (section: NavSection) => void;
}

export function DiscoverStorageView({
  workspace,
  pooledState,
  focusedProviderId,
  onConsumeFocusedProvider,
  onNavigate,
}: DiscoverStorageViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | ProviderCategory>('all');
  const [recentIds, setRecentIds] = useState<ActiveCloudProvider[]>(() => {
    try {
      const raw = window.localStorage.getItem(RECENT_PROVIDERS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.slice(0, 6);
      }
    } catch {
      // Ignore storage access restrictions
    }
    return [];
  });

  const [detailProvider, setDetailProvider] = useState<StorageProviderDefinition | null>(null);
  const [detailTab, setDetailTab] = useState<'overview' | 'connect'>('overview');

  const { entitlements, providers } = workspace;
  const pooledAccounts = useMemo(() => pooledState?.accounts ?? [], [pooledState?.accounts]);
  const atAccountLimit = entitlements.connected_accounts_count >= entitlements.max_cloud_accounts;

  function recordRecentView(providerId: ActiveCloudProvider) {
    setRecentIds((prev) => {
      const next = [providerId, ...prev.filter((id) => id !== providerId)].slice(0, 5);
      try {
        window.localStorage.setItem(RECENT_PROVIDERS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }

  function openProviderModal(
    provider: StorageProviderDefinition,
    initialTab: 'overview' | 'connect' = 'overview',
  ) {
    recordRecentView(provider.id);
    setDetailProvider(provider);
    setDetailTab(initialTab);
  }

  useEffect(() => {
    if (focusedProviderId) {
      const found = providers.find((p) => p.id === focusedProviderId);
      if (found) {
        openProviderModal(found, 'connect');
      }
      onConsumeFocusedProvider?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedProviderId]);

  const connectedCountByProvider = useMemo(() => {
    const map = new Map<ActiveCloudProvider, number>();
    for (const acc of pooledAccounts) {
      if (acc.provider === 'skyvault_paid' || acc.status === 'awaiting_credentials') continue;
      const key = (acc.preset ?? acc.provider) as ActiveCloudProvider;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [pooledAccounts]);

  const filteredProviders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return providers
      .filter((p) => categoryFilter === 'all' || p.category === categoryFilter)
      .filter((p) => {
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.short_name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          CATEGORY_LABELS[p.category].toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.default_order - b.default_order);
  }, [providers, searchQuery, categoryFilter]);

  const recentlyViewedDefs = useMemo(
    () =>
      recentIds
        .map((id) => providers.find((p) => p.id === id))
        .filter((p): p is StorageProviderDefinition => Boolean(p)),
    [recentIds, providers],
  );

  function renderProviderCard(provider: StorageProviderDefinition) {
    const connectedCount = connectedCountByProvider.get(provider.id) ?? 0;

    return (
      <div
        key={provider.id}
        className="sv-card rounded-xl p-5 flex flex-col justify-between gap-4"
      >
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <ProviderLogo provider={provider.id} size="md" />
              <div className="min-w-0">
                <h3 className="text-sm font-semibold font-display text-[var(--sv-heading)] truncate">
                  {provider.name}
                </h3>
                <p className="text-[11px] text-[var(--sv-text-secondary)]">
                  {CATEGORY_LABELS[provider.category]}
                  {connectedCount > 0 ? ` · ${connectedCount} linked` : ''}
                </p>
              </div>
            </div>
            <StatusBadge compact tone="warning" label="Coming Soon" />
          </div>

          <p className="text-xs text-[var(--sv-text-secondary)] leading-relaxed">
            {provider.description}
          </p>

          <div className="text-[11px] text-[var(--sv-text-secondary)] space-y-1 pt-1 border-t border-[var(--sv-border)]">
            <div>
              <span className="font-medium text-[var(--sv-text)]">Capabilities:</span>{' '}
              {[
                provider.capabilities.upload_files && 'Upload',
                provider.capabilities.download_files && 'Download',
                provider.capabilities.delete_files && 'Delete',
                provider.capabilities.multi_account && 'Pooled Overflow',
                provider.capabilities.storage_quota && 'Quota',
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
            <div>
              <span className="font-medium text-[var(--sv-text)]">Free Quota Hint:</span>{' '}
              {provider.typical_free_quota_hint}
            </div>
            <div>
              <span className="font-medium text-[var(--sv-text)]">Connection Status:</span>{' '}
              Coming soon · Disabled for initial launch
            </div>
          </div>
        </div>

        <div className="pt-3 border-t border-[var(--sv-border)] flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => openProviderModal(provider, 'connect')}
            className="flex-1 min-w-[120px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text-secondary)] hover:bg-[var(--sv-surface-muted)] transition-colors"
          >
            <Clock className="w-3.5 h-3.5 text-[var(--sv-warning)]" aria-hidden="true" />
            <span>Coming Soon</span>
          </button>

          <button
            type="button"
            onClick={() => openProviderModal(provider, 'overview')}
            className="px-3 py-2 rounded-lg text-xs font-medium text-[var(--sv-accent-link)] hover:bg-[var(--sv-surface-muted)]"
          >
            View Details
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <section className="sv-hero-card rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1 max-w-2xl">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[var(--sv-accent-link)]" aria-hidden="true" />
            <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
              Discover Storage — Supported External Providers
            </h2>
          </div>
          <p className="text-xs text-[var(--sv-text-secondary)]">
            Preview supported external cloud storage providers planned for Sky Vault. Storage integrations and external OAuth/API connections are temporarily disabled for the initial launch.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] px-3.5 py-2 text-xs">
            <span className="text-[var(--sv-text-secondary)]">Connected Accounts: </span>
            <strong className="font-mono tabular-nums text-[var(--sv-heading)]">
              {entitlements.connected_accounts_count} / {entitlements.max_cloud_accounts}
            </strong>
            <span className="ml-2 text-[var(--sv-accent-link)] font-semibold">
              ({entitlements.plan_name})
            </span>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('dashboard')}
            className="sv-primary-btn inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold"
          >
            <Laptop className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Back to Dashboard</span>
          </button>
        </div>
      </section>

      <div
        role="status"
        className="rounded-xl border border-[var(--sv-warning-fill)]/40 bg-[var(--sv-warning-bg)] px-4 py-3 text-xs text-[var(--sv-warning)] flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{UNAVAILABLE_MESSAGE}</span>
        </div>
        {atAccountLimit && (
          <button
            type="button"
            onClick={() => onNavigate('plans')}
            className="font-semibold underline whitespace-nowrap"
          >
            View Plans
          </button>
        )}
      </div>

      {/* Search, Suggestions & Category Filters */}
      <section className="sv-card rounded-xl p-4 space-y-3">
        <div className="flex flex-col md:flex-row gap-3">
          <div className="flex-1 relative">
            <Search
              className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search providers (e.g. Google Drive, Dropbox, OneDrive, Box, Cloudflare R2, MEGA, WebDAV, SFTP)..."
              aria-label="Search cloud storage providers"
              className="w-full pl-9 pr-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
            />
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'consumer', label: 'Cloud Drives' },
                { id: 'object_storage', label: 'S3 Object Storage' },
                { id: 'privacy', label: 'Encrypted Drive' },
                { id: 'enterprise', label: 'WebDAV / SFTP' },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategoryFilter(cat.id)}
                className={`px-3 py-2 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap ${
                  categoryFilter === cat.id
                    ? 'border-[var(--sv-accent)] bg-[var(--sv-selected-bg)] text-[var(--sv-heading)] font-semibold'
                    : 'border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--sv-text-secondary)]">Suggestions:</span>
          {SEARCH_SUGGESTIONS.map((term) => (
            <button
              key={term}
              type="button"
              onClick={() => setSearchQuery(term)}
              className="px-2.5 py-1 rounded-md border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)] transition-colors"
            >
              {term}
            </button>
          ))}
          {(searchQuery || categoryFilter !== 'all') && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setCategoryFilter('all');
              }}
              className="text-[var(--sv-accent-link)] font-semibold hover:underline ml-auto"
            >
              Reset Filters
            </button>
          )}
        </div>
      </section>

      {/* Recently Viewed Strip */}
      {recentlyViewedDefs.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--sv-text-secondary)]">
            Recently Viewed Providers
          </h3>
          <div className="flex flex-wrap gap-2">
            {recentlyViewedDefs.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => openProviderModal(p, 'overview')}
                className="sv-card px-3 py-2 rounded-lg inline-flex items-center gap-2 text-xs font-medium text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)] transition-colors"
              >
                <ProviderLogo provider={p.id} size="sm" />
                <span>{p.name}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Provider Cards Grid */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
              External Storage Directory ({filteredProviders.length})
            </h2>
            <p className="text-xs text-[var(--sv-text-secondary)]">
              Providers listed below are slated for upcoming connector activation.
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--sv-text-secondary)]">
            <Lock className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
            <span>AES-256-GCM encrypted server vault</span>
          </span>
        </div>

        {filteredProviders.length === 0 ? (
          <div className="sv-card rounded-xl p-8 text-center space-y-2">
            <p className="text-sm font-semibold text-[var(--sv-heading)]">
              No matching storage providers found
            </p>
            <p className="text-xs text-[var(--sv-text-secondary)]">
              Try searching for Google Drive, Dropbox, OneDrive, Cloudflare R2, Backblaze B2, MEGA, WebDAV, or SFTP.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredProviders.map(renderProviderCard)}
          </div>
        )}
      </section>

      {/* Provider Details / Unavailable Notice Modal */}
      {detailProvider && (
        <div
          className="fixed inset-0 z-50 backdrop-blur-[2px] flex items-center justify-center p-4"
          style={{ backgroundColor: 'var(--sv-backdrop)' }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="provider-modal-title"
        >
          <div className="sv-card w-full max-w-2xl rounded-2xl p-6 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <ProviderLogo provider={detailProvider.id} size="lg" />
                <div className="min-w-0">
                  <h2
                    id="provider-modal-title"
                    className="text-lg font-bold font-display text-[var(--sv-heading)] truncate"
                  >
                    {detailProvider.name}
                  </h2>
                  <p className="text-xs text-[var(--sv-text-secondary)]">
                    {CATEGORY_LABELS[detailProvider.category]} · {detailProvider.typical_free_quota_hint}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setDetailProvider(null)}
                aria-label="Close provider details"
                className="p-1.5 rounded-lg text-[var(--sv-text-secondary)] hover:bg-[var(--sv-surface-muted)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Tabs */}
            <div className="flex flex-wrap gap-1.5 p-1 rounded-lg bg-[var(--sv-input-bg)] border border-[var(--sv-border)]">
              {(
                [
                  { id: 'overview', label: 'Capabilities & Permissions' },
                  { id: 'connect', label: 'Connect Account' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDetailTab(tab.id)}
                  className={`flex-1 px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                    detailTab === tab.id
                      ? 'bg-[var(--sv-accent)] text-[var(--sv-accent-text)] font-semibold'
                      : 'text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {detailTab === 'overview' && (
              <div className="space-y-4">
                <p className="text-xs text-[var(--sv-text)] leading-relaxed">
                  {detailProvider.description}
                </p>

                <div className="rounded-xl border border-[var(--sv-border)] bg-[var(--sv-input-bg)] p-4 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--sv-heading)]">
                    <ShieldCheck className="w-4 h-4 text-[var(--sv-accent-link)]" aria-hidden="true" />
                    <span>Encryption & Security Summary</span>
                  </div>
                  <p className="text-xs text-[var(--sv-text-secondary)]">
                    {detailProvider.permission_summary}
                  </p>
                  <div className="text-[11px] text-[var(--sv-text-secondary)]">
                    Typical Free Allocation:{' '}
                    <strong className="text-[var(--sv-text)]">
                      {formatBytes(detailProvider.typical_free_quota_bytes)}
                    </strong>{' '}
                    ({detailProvider.typical_free_quota_hint})
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-[var(--sv-heading)]">
                    Planned Capabilities
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {Object.entries(detailProvider.capabilities).map(([key, supported]) => (
                      <div
                        key={key}
                        className={`px-3 py-2 rounded-lg border text-xs flex items-center gap-2 ${
                          supported
                            ? 'border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)]'
                            : 'border-[var(--sv-border)]/60 bg-[var(--sv-bg)] text-[var(--sv-text-secondary)] opacity-70'
                        }`}
                      >
                        {supported ? (
                          <Check className="w-3.5 h-3.5 text-[var(--sv-success)] shrink-0" aria-hidden="true" />
                        ) : (
                          <X className="w-3.5 h-3.5 text-[var(--sv-text-secondary)] shrink-0" aria-hidden="true" />
                        )}
                        <span className="truncate">{CAPABILITY_LABELS[key] ?? key}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {detailTab === 'connect' && (
              <div className="space-y-4">
                <div className="rounded-xl border border-[var(--sv-warning-fill)]/40 bg-[var(--sv-warning-bg)] p-5 space-y-2.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--sv-warning)]">
                    <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{detailProvider.name} — Coming Soon</span>
                  </div>
                  <p className="text-xs text-[var(--sv-text)] leading-relaxed">
                    {UNAVAILABLE_MESSAGE}
                  </p>
                </div>

                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setDetailProvider(null)}
                    className="px-4 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text)] hover:bg-[var(--sv-surface-muted)]"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDetailProvider(null);
                      onNavigate('dashboard');
                    }}
                    className="sv-primary-btn inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold"
                  >
                    <span>Return to Dashboard</span>
                    <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
