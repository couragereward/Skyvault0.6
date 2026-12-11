import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  FolderUp,
  HardDrive,
  Laptop,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { formatBytes } from '../../lib/constants';
import type { DrawerSlug, WorkspacePayload } from '../../types/skyvault';
import type { NavSection } from '../AppShell';
import { StatusBadge } from '../StatusBadge';

interface CompleteDeviceBackupViewProps {
  workspace: WorkspacePayload;
  onNavigate: (section: NavSection) => void;
  onUploadBackupChunked: (params: {
    file: File;
    relativePath?: string;
    drawerSlug?: DrawerSlug;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
  }) => Promise<unknown>;
  onRecordBackupRun: (payload: {
    device_name?: string;
    files_processed: number;
    bytes_transferred: number;
    status?: 'verified' | 'failed';
    error_message?: string | null;
  }) => Promise<unknown>;
}

type QueueItemStatus = 'queued' | 'uploading' | 'completed' | 'failed' | 'cancelled';

interface BackupQueueItem {
  id: string;
  file: File;
  relativePath: string;
  size: number;
  progress: number;
  status: QueueItemStatus;
  error?: string;
}

export function CompleteDeviceBackupView({
  workspace,
  onNavigate,
  onUploadBackupChunked,
  onRecordBackupRun,
}: CompleteDeviceBackupViewProps) {
  const { entitlements, native_storage, feature_flags } = workspace;
  const storageEnabled = feature_flags.storage_integrations_enabled === true;
  const hasPremiumAccess = entitlements.has_native_vault_access;

  const [queue, setQueue] = useState<BackupQueueItem[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [running, setRunning] = useState(false);
  const [deviceName, setDeviceName] = useState(() => {
    if (typeof navigator !== 'undefined' && navigator.platform) {
      return `My Device (${navigator.platform})`;
    }
    return 'My Personal Device';
  });
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const cancelledIdsRef = useRef<Set<string>>(new Set());

  const totalQueuedBytes = useMemo(
    () => queue.reduce((sum, item) => sum + item.size, 0),
    [queue],
  );
  const completedBytes = useMemo(
    () =>
      queue.reduce((sum, item) => {
        if (item.status === 'completed') return sum + item.size;
        if (item.status === 'uploading') return sum + Math.round((item.progress / 100) * item.size);
        return sum;
      }, 0),
    [queue],
  );
  const overallPercent =
    totalQueuedBytes > 0 ? Math.min(100, Math.round((completedBytes / totalQueuedBytes) * 100)) : 0;

  const counts = useMemo(() => {
    let queued = 0;
    let uploading = 0;
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    for (const item of queue) {
      if (item.status === 'queued') queued += 1;
      else if (item.status === 'uploading') uploading += 1;
      else if (item.status === 'completed') completed += 1;
      else if (item.status === 'failed') failed += 1;
      else if (item.status === 'cancelled') cancelled += 1;
    }
    return { queued, uploading, completed, failed, cancelled };
  }, [queue]);

  function addFilesToQueue(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setFeedback(null);
    setQueue((prev) => {
      const existingKeys = new Set(prev.map((p) => `${p.relativePath}:${p.size}`));
      const additions: BackupQueueItem[] = [];
      for (const file of files) {
        const rel =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath?.trim() || file.name;
        const key = `${rel}:${file.size}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        additions.push({
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          relativePath: rel,
          size: file.size,
          progress: 0,
          status: 'queued',
        });
      }
      return [...prev, ...additions];
    });
  }

  function removeQueueItem(id: string) {
    cancelledIdsRef.current.add(id);
    const controller = abortControllersRef.current.get(id);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(id);
    }
    setQueue((prev) => prev.filter((item) => item.id !== id));
  }

  function cancelItem(id: string) {
    cancelledIdsRef.current.add(id);
    const controller = abortControllersRef.current.get(id);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(id);
    }
    setQueue((prev) =>
      prev.map((item) =>
        item.id === id && (item.status === 'queued' || item.status === 'uploading')
          ? { ...item, status: 'cancelled', error: 'Cancelled by user' }
          : item,
      ),
    );
  }

  function cancelAllActive() {
    for (const item of queue) {
      if (item.status === 'queued' || item.status === 'uploading') {
        cancelledIdsRef.current.add(item.id);
      }
    }
    for (const [, controller] of abortControllersRef.current.entries()) {
      controller.abort();
    }
    abortControllersRef.current.clear();
    setQueue((prev) =>
      prev.map((item) =>
        item.status === 'queued' || item.status === 'uploading'
          ? { ...item, status: 'cancelled', error: 'Cancelled by user' }
          : item,
      ),
    );
  }

  async function runQueue(targetItems?: BackupQueueItem[]) {
    if (!hasPremiumAccess) {
      setFeedback({
        tone: 'error',
        text: 'Complete Device Backup requires an active Sky Vault Premium subscription. Upgrade your plan to back up personal files.',
      });
      return;
    }

    const itemsToRun =
      targetItems ?? queue.filter((q) => q.status === 'queued' || q.status === 'failed');
    if (itemsToRun.length === 0) return;

    const candidates = itemsToRun.map((item) => item.id);
    for (const id of candidates) {
      cancelledIdsRef.current.delete(id);
    }

    setRunning(true);
    setFeedback(null);

    let successCount = 0;
    let successBytes = 0;
    let failCount = 0;
    let lastError: string | null = null;

    setQueue((prev) =>
      prev.map((item) =>
        candidates.includes(item.id)
          ? { ...item, status: 'queued', progress: 0, error: undefined }
          : item,
      ),
    );

    for (const itemSnapshot of itemsToRun) {
      const id = itemSnapshot.id;
      if (cancelledIdsRef.current.has(id)) continue;

      const controller = new AbortController();
      abortControllersRef.current.set(id, controller);

      setQueue((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, status: 'uploading', progress: 0, error: undefined } : item,
        ),
      );

      try {
        await onUploadBackupChunked({
          file: itemSnapshot.file,
          relativePath: itemSnapshot.relativePath,
          signal: controller.signal,
          onProgress: (pct) => {
            setQueue((prev) =>
              prev.map((item) => (item.id === id ? { ...item, progress: pct } : item)),
            );
          },
        });
        abortControllersRef.current.delete(id);
        successCount += 1;
        successBytes += itemSnapshot.size;
        setQueue((prev) =>
          prev.map((item) =>
            item.id === id ? { ...item, status: 'completed', progress: 100 } : item,
          ),
        );
      } catch (err) {
        abortControllersRef.current.delete(id);
        const aborted = err instanceof DOMException && err.name === 'AbortError';
        const message = aborted
          ? 'Cancelled by user'
          : err instanceof Error
            ? err.message
            : 'Backup upload failed';
        if (!aborted) {
          failCount += 1;
          lastError = message;
        }
        setQueue((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: aborted ? 'cancelled' : 'failed',
                  error: message,
                }
              : item,
          ),
        );
      }
    }

    if (successCount > 0 || failCount > 0) {
      await onRecordBackupRun({
        device_name: deviceName.trim() || 'My Personal Device',
        files_processed: successCount,
        bytes_transferred: successBytes,
        status: failCount > 0 && successCount === 0 ? 'failed' : 'verified',
        error_message:
          failCount > 0 ? `${failCount} file(s) failed: ${lastError ?? 'Check details'}` : null,
      }).catch(() => undefined);
    }

    setRunning(false);

    if (failCount === 0 && successCount > 0) {
      setFeedback({
        tone: 'success',
        text: `Backed up and SHA-256 verified ${successCount} file(s) (${formatBytes(successBytes)}) into your Sky Vault Storage.`,
      });
    } else if (failCount > 0 && successCount > 0) {
      setFeedback({
        tone: 'warning',
        text: `Completed ${successCount} file(s), while ${failCount} failed. Use Retry Failed below to resume failed files.`,
      });
    } else if (failCount > 0) {
      setFeedback({
        tone: 'error',
        text: lastError || 'Backup failed. Review the file errors below and retry.',
      });
    }
  }

  return (
    <div className="space-y-6">
      {/* Hero Summary Card */}
      <section className="sv-hero-card rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-4 max-w-2xl">
            <div className="w-11 h-11 rounded-xl border border-[var(--sv-border)] bg-[var(--sv-input-bg)] flex items-center justify-center shrink-0">
              <Laptop className="w-5 h-5 text-[var(--sv-accent-link)]" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-bold font-display text-[var(--sv-heading)]">
                  Complete Device Backup
                </h2>
                <StatusBadge
                  compact
                  tone={!storageEnabled ? 'warning' : hasPremiumAccess ? 'success' : 'warning'}
                  label={
                    !storageEnabled
                      ? 'Coming Soon'
                      : hasPremiumAccess
                        ? `${entitlements.plan_name} Unlocked`
                        : 'Premium Feature'
                  }
                />
              </div>
              <p className="text-xs text-[var(--sv-text-secondary)] leading-relaxed">
                Select personal files or entire folders from your device to upload with chunked streaming and SHA-256 lossless verification directly into your isolated Sky Vault storage.
              </p>
            </div>
          </div>

          <div className="text-right tabular-nums">
            <div className="text-xl font-bold font-display text-[var(--sv-heading)]">
              {native_storage.total_quota_bytes > 0
                ? `${formatBytes(native_storage.used_bytes)} / ${formatBytes(native_storage.total_quota_bytes)}`
                : '0 GB Native Quota'}
            </div>
            <div className="text-xs text-[var(--sv-text-secondary)]">
              {hasPremiumAccess
                ? `${formatBytes(native_storage.remaining_bytes)} remaining in Sky Vault`
                : 'Requires Premium or Premium Plus subscription'}
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] px-4 py-3 text-xs text-[var(--sv-text-secondary)] flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 text-[var(--sv-accent-link)] shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            <strong className="text-[var(--sv-text)]">Personal Files Scope:</strong> For browser security and data safety, Complete Device Backup backs up the personal files and folders you explicitly choose (documents, photos, videos, archives, audio). Operating system files, installed applications, and restricted browser/system directories are never accessed.
          </span>
        </div>
      </section>

      {feedback && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-xs font-medium flex items-center justify-between gap-2 ${
            feedback.tone === 'success'
              ? 'border-[var(--sv-success-fill)]/30 bg-[var(--sv-success-bg)] text-[var(--sv-success)]'
              : feedback.tone === 'warning'
                ? 'border-[var(--sv-warning-fill)]/30 bg-[var(--sv-warning-bg)] text-[var(--sv-warning)]'
                : 'border-[var(--sv-error-fill)]/30 bg-[var(--sv-error-bg)] text-[var(--sv-error)]'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} aria-label="Dismiss notification">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Initial Launch Storage Gate or Subscription Gate */}
      {!storageEnabled ? (
        <section className="sv-card rounded-xl p-6 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="space-y-2 max-w-2xl">
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--sv-warning)]">
                <AlertTriangle className="w-4 h-4" aria-hidden="true" />
                <span>Initial Launch Notice — Coming Soon</span>
              </div>
              <h3 className="text-base font-bold font-display text-[var(--sv-heading)]">
                Complete Device Backup is temporarily disabled
              </h3>
              <p className="text-xs text-[var(--sv-text-secondary)] leading-relaxed">
                External storage connections, real file uploads, and device backup transfers are not available yet. No files are transferred or claimed as backed up during this initial account launch.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => onNavigate('dashboard')}
                className="sv-primary-btn inline-flex items-center gap-2 px-5 py-2.5 rounded-lg text-xs font-semibold"
              >
                <span>Return to Dashboard</span>
                <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>
      ) : !hasPremiumAccess ? (
        <section className="sv-card rounded-xl p-6 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="space-y-2 max-w-2xl">
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--sv-warning)]">
                <Lock className="w-4 h-4" aria-hidden="true" />
                <span>Sky Vault Premium Subscription Required</span>
              </div>
              <h3 className="text-base font-bold font-display text-[var(--sv-heading)]">
                Upgrade to unlock Complete Device Backup (100 GB – 500 GB)
              </h3>
              <p className="text-xs text-[var(--sv-text-secondary)] leading-relaxed">
                Your account is currently on the <strong>{entitlements.plan_name}</strong> plan ({entitlements.subscription_status.replace(/_/g, ' ')}). Complete Device Backup stores your selected device folders directly inside Sky Vault&apos;s dedicated lossless storage vault, which requires an active <strong>Premium</strong> or <strong>Premium Plus</strong> subscription.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => onNavigate('plans')}
                className="sv-primary-btn inline-flex items-center gap-2 px-5 py-2.5 rounded-lg text-xs font-semibold"
              >
                <span>View Plans &amp; Upgrade</span>
                <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-[var(--sv-border)] text-xs">
            <div className="rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] p-3.5 space-y-1">
              <div className="font-semibold text-[var(--sv-heading)]">Multi-File &amp; Folder Selection</div>
              <p className="text-[var(--sv-text-secondary)]">
                Choose entire folders or drag-and-drop batches of personal documents, photos, and videos.
              </p>
            </div>
            <div className="rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] p-3.5 space-y-1">
              <div className="font-semibold text-[var(--sv-heading)]">Chunked Progress &amp; Retry</div>
              <p className="text-[var(--sv-text-secondary)]">
                Track per-file and total upload progress, cancel in flight, or retry failed files cleanly.
              </p>
            </div>
            <div className="rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] p-3.5 space-y-1">
              <div className="font-semibold text-[var(--sv-heading)]">SHA-256 Lossless Storage</div>
              <p className="text-[var(--sv-text-secondary)]">
                Verified directly inside My Sky Vault Storage and organized into your Storage Drawers.
              </p>
            </div>
          </div>
        </section>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left Column: Device Selector & Dropzone */}
          <div className="lg:col-span-5 space-y-4">
            <section className="sv-card rounded-xl p-5 space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="backup-device-name"
                  className="block text-xs font-medium text-[var(--sv-text)]"
                >
                  Device Label
                </label>
                <input
                  id="backup-device-name"
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  disabled={running}
                  placeholder="My Laptop"
                  className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
                />
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragActive(false);
                  if (e.dataTransfer.files?.length) {
                    addFilesToQueue(e.dataTransfer.files);
                  }
                }}
                className={`rounded-xl border-2 border-dashed p-6 text-center space-y-3 transition-colors ${
                  dragActive
                    ? 'border-[var(--sv-accent)] bg-[var(--sv-selected-bg)]'
                    : 'border-[var(--sv-border)] bg-[var(--sv-input-bg)]'
                }`}
              >
                <FolderUp
                  className="w-8 h-8 text-[var(--sv-accent-link)] mx-auto"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-[var(--sv-heading)]">
                    Drop personal files here
                  </p>
                  <p className="text-xs text-[var(--sv-text-secondary)]">
                    Or select multiple files or an entire personal folder from your device.
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) addFilesToQueue(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={folderInputRef}
                    type="file"
                    multiple
                    {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) addFilesToQueue(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => fileInputRef.current?.click()}
                    className="sv-primary-btn inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-60"
                  >
                    <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Select Files</span>
                  </button>
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => folderInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-surface-elevated)] hover:bg-[var(--sv-surface-muted)] disabled:opacity-60"
                  >
                    <FolderUp className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
                    <span>Select Folder</span>
                  </button>
                </div>
              </div>

              {/* Overall Progress Summary */}
              {queue.length > 0 && (
                <div className="rounded-xl border border-[var(--sv-border)] bg-[var(--sv-input-bg)] p-4 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-[var(--sv-heading)]">
                      Overall Backup Progress ({counts.completed}/{queue.length})
                    </span>
                    <span className="font-mono tabular-nums text-[var(--sv-text)]">
                      {overallPercent}%
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-[var(--sv-surface)] overflow-hidden">
                    <div
                      className="h-full bg-[var(--sv-accent)] transition-[width]"
                      style={{ width: `${overallPercent}%` }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--sv-text-secondary)] tabular-nums">
                    <span>Total Selected: {formatBytes(totalQueuedBytes)}</span>
                    <span>
                      {counts.failed > 0
                        ? `${counts.failed} failed`
                        : counts.uploading > 0
                          ? 'Streaming encrypted chunks...'
                          : counts.queued > 0
                            ? `${counts.queued} ready`
                            : 'Batch finished'}
                    </span>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={running || (counts.queued === 0 && counts.failed === 0)}
                  onClick={() => void runQueue()}
                  className="sv-primary-btn flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg text-xs font-semibold disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{running ? 'Backing Up Files...' : 'Start Backup'}</span>
                </button>

                {running ? (
                  <button
                    type="button"
                    onClick={cancelAllActive}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-lg text-xs font-semibold border border-[var(--sv-error)]/40 text-[var(--sv-error)] bg-[var(--sv-error-bg)]"
                  >
                    <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Cancel All</span>
                  </button>
                ) : (
                  <>
                    {counts.failed > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          void runQueue(queue.filter((i) => i.status === 'failed'))
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-lg text-xs font-semibold border border-[var(--sv-border)] bg-[var(--sv-input-bg)] hover:bg-[var(--sv-surface-muted)]"
                      >
                        <RefreshCw className="w-3.5 h-3.5 text-[var(--sv-accent-link)]" aria-hidden="true" />
                        <span>Retry Failed ({counts.failed})</span>
                      </button>
                    )}
                    {queue.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setQueue([])}
                        className="px-3 py-2.5 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]"
                      >
                        Clear List
                      </button>
                    )}
                  </>
                )}
              </div>
            </section>
          </div>

          {/* Right Column: Review & Upload Queue */}
          <div className="lg:col-span-7 space-y-4">
            <section className="sv-card rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[var(--sv-border)] flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold font-display text-[var(--sv-heading)]">
                    Selected Files Queue ({queue.length})
                  </h3>
                  <p className="text-xs text-[var(--sv-text-secondary)]">
                    Completed files appear immediately in My Sky Vault Storage and Storage Drawers.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => onNavigate('native_vault')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-[var(--sv-accent-link)] hover:bg-[var(--sv-surface-muted)]"
                >
                  <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Open My Sky Vault</span>
                </button>
              </div>

              {queue.length === 0 ? (
                <div className="p-8 text-center space-y-2 text-xs text-[var(--sv-text-secondary)]">
                  <p className="font-semibold text-[var(--sv-heading)]">No files queued yet</p>
                  <p>
                    Use Select Files or Select Folder on the left to review files before backing them up to your personal Sky Vault.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--sv-border)] max-h-[520px] overflow-y-auto">
                  {queue.map((item) => (
                    <div key={item.id} className="p-4 space-y-2">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-[var(--sv-text)] truncate">
                            {item.file.name}
                          </div>
                          <div className="text-[11px] font-mono text-[var(--sv-text-secondary)] truncate">
                            {item.relativePath} · {formatBytes(item.size)}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <StatusBadge
                            compact
                            tone={
                              item.status === 'completed'
                                ? 'success'
                                : item.status === 'failed'
                                  ? 'error'
                                  : item.status === 'uploading'
                                    ? 'warning'
                                    : 'neutral'
                            }
                            label={
                              item.status === 'completed'
                                ? 'Verified'
                                : item.status === 'uploading'
                                  ? `${item.progress}%`
                                  : item.status === 'failed'
                                    ? 'Failed'
                                    : item.status === 'cancelled'
                                      ? 'Cancelled'
                                      : 'Queued'
                            }
                          />

                          {item.status === 'uploading' ? (
                            <button
                              type="button"
                              onClick={() => cancelItem(item.id)}
                              aria-label={`Cancel ${item.file.name}`}
                              className="px-2 py-1 rounded text-[11px] font-semibold text-[var(--sv-error)] border border-[var(--sv-error)]/40 hover:bg-[var(--sv-error-bg)]"
                            >
                              Cancel
                            </button>
                          ) : item.status === 'failed' || item.status === 'cancelled' ? (
                            <button
                              type="button"
                              disabled={running}
                              onClick={() => void runQueue([item])}
                              aria-label={`Retry ${item.file.name}`}
                              className="px-2 py-1 rounded text-[11px] font-semibold border border-[var(--sv-border)] bg-[var(--sv-input-bg)] hover:bg-[var(--sv-surface-muted)] disabled:opacity-50"
                            >
                              Retry
                            </button>
                          ) : null}

                          {item.status !== 'uploading' && (
                            <button
                              type="button"
                              onClick={() => removeQueueItem(item.id)}
                              aria-label={`Remove ${item.file.name}`}
                              className="p-1 rounded text-[var(--sv-text-secondary)] hover:text-[var(--sv-error)]"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {(item.status === 'uploading' || item.status === 'completed') && (
                        <div className="h-1.5 w-full rounded-full bg-[var(--sv-input-bg)] overflow-hidden">
                          <div
                            className={`h-full transition-[width] ${
                              item.status === 'completed'
                                ? 'bg-[var(--sv-success-fill)]'
                                : 'bg-[var(--sv-accent)]'
                            }`}
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                      )}

                      {item.error && (
                        <div className="text-[11px] text-[var(--sv-error)] flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span>{item.error}</span>
                        </div>
                      )}

                      {item.status === 'completed' && (
                        <div className="text-[11px] text-[var(--sv-success)] flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span>Uploaded &amp; SHA-256 verified in My Sky Vault Storage</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
