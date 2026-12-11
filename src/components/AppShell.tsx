import {
  AlertTriangle,
  Bell,
  BotMessageSquare,
  CheckCheck,
  Cloud,
  Compass,
  CreditCard,
  FolderKanban,
  HardDrive,
  HardDriveDownload,
  History,
  Laptop,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Settings,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { APP_NAME, formatDateTime } from '../lib/constants';
import type { AuditLogRecord, PlanRecord, ProfileRecord, ThemePreference } from '../types/skyvault';
import { ThemeSelector } from './ThemeSelector';
import { TierLogo } from './TierLogo';

export type NavSection =
  | 'dashboard'
  | 'discover'
  | 'accounts'
  | 'native_vault'
  | 'drawers'
  | 'backups'
  | 'device_backup'
  | 'recovery'
  | 'plans'
  | 'svi'
  | 'settings';

interface AppShellProps {
  activeSection: NavSection;
  onNavigate: (section: NavSection) => void;
  profile: ProfileRecord;
  plans: PlanRecord[];
  auditLog?: AuditLogRecord[];
  overQuota?: boolean;
  failedBackupsCount?: number;
  legacyMigrationNotice?: string | null;
  onDismissLegacyNotice?: () => void;
  themePreference: ThemePreference;
  onSelectTheme: (theme: ThemePreference) => void;
  onSignOut: () => void;
  onReplaySplash: () => void;
  children: ReactNode;
}

const BASE_NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'discover', label: 'Discover Storage', icon: Compass },
  { id: 'accounts', label: 'Connected Accounts', icon: Cloud },
  { id: 'native_vault', label: 'My Sky Vault Storage', icon: HardDrive },
  { id: 'drawers', label: 'Storage Drawers', icon: FolderKanban },
  { id: 'backups', label: 'Lossless Backups', icon: History },
  { id: 'device_backup', label: 'Complete Device Backup', icon: Laptop },
  { id: 'recovery', label: 'Recovery Centre', icon: HardDriveDownload },
  { id: 'plans', label: 'Plans & Billing', icon: CreditCard },
  { id: 'svi', label: 'Sky Vault Intelligence', icon: BotMessageSquare },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function AppShell({
  activeSection,
  onNavigate,
  profile,
  plans,
  auditLog = [],
  overQuota = false,
  failedBackupsCount = 0,
  legacyMigrationNotice,
  onDismissLegacyNotice,
  themePreference,
  onSelectTheme,
  onSignOut,
  onReplaySplash,
  children,
}: AppShellProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const notifRef = useRef<HTMLDivElement | null>(null);
  const readKey = `skyvault.notif_read_at.${profile.user_id}`;
  const [lastReadMs, setLastReadMs] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem(readKey);
      return raw ? Number(raw) || 0 : 0;
    } catch {
      return 0;
    }
  });

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(readKey);
      setLastReadMs(raw ? Number(raw) || 0 : 0);
    } catch {
      setLastReadMs(0);
    }
  }, [readKey]);

  useEffect(() => {
    if (!notifOpen) return;
    function handleOutsideClick(e: MouseEvent) {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [notifOpen]);

  const notifications = useMemo(() => {
    const items: Array<{
      id: string;
      title: string;
      detail: string;
      timeLabel: string;
      ts: number;
      tone: 'warning' | 'error' | 'info';
      target: NavSection;
    }> = [];

    if (overQuota) {
      items.push({
        id: 'alert-over-quota',
        title: 'Sky Vault Storage Quota Exceeded',
        detail: 'Free up space or upgrade your plan to continue backing up device files.',
        timeLabel: 'Action required',
        ts: Date.now(),
        tone: 'warning',
        target: 'plans',
      });
    }
    if (failedBackupsCount > 0) {
      items.push({
        id: 'alert-failed-backups',
        title: `${failedBackupsCount} Backup Run(s) Failed`,
        detail: 'Inspect failed backup batches in Lossless Backups or retry queued files.',
        timeLabel: 'Needs attention',
        ts: Date.now(),
        tone: 'error',
        target: 'backups',
      });
    }

    for (const entry of auditLog.slice(0, 8)) {
      const ts = new Date(entry.created_at).getTime() || 0;
      const metaName =
        typeof entry.metadata?.name === 'string'
          ? entry.metadata.name
          : typeof entry.metadata?.plan_id === 'string'
            ? entry.metadata.plan_id
            : entry.resource_type;
      items.push({
        id: entry.id,
        title: entry.action.replace(/_/g, ' '),
        detail: `${metaName}`,
        timeLabel: formatDateTime(entry.created_at),
        ts,
        tone: 'info',
        target:
          entry.resource_type === 'native_storage'
            ? 'native_vault'
            : entry.resource_type === 'subscription' || entry.resource_type === 'entitlements'
              ? 'plans'
              : 'settings',
      });
    }
    return items;
  }, [overQuota, failedBackupsCount, auditLog]);

  const unreadCount = useMemo(
    () => notifications.filter((n) => n.ts > lastReadMs).length,
    [notifications, lastReadMs],
  );

  function markNotificationsRead() {
    const now = Date.now();
    setLastReadMs(now);
    try {
      window.localStorage.setItem(readKey, String(now));
    } catch {
      // Ignore storage access errors
    }
  }

  const visibleNavItems = BASE_NAV_ITEMS;
  const currentPlan = plans.find((p) => p.id === profile.plan_id) ?? plans[0];
  const currentNav = visibleNavItems.find((item) => item.id === activeSection);

  const renderNavList = (collapsed: boolean, onAfterClick?: () => void) => (
    <nav aria-label="Primary navigation" className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
      {visibleNavItems.map((item) => {
        const Icon = item.icon;
        const active = item.id === activeSection;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              onNavigate(item.id);
              onAfterClick?.();
            }}
            title={collapsed ? item.label : undefined}
            aria-current={active ? 'page' : undefined}
            className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap min-h-[40px] ${
              active
                ? 'sv-primary-btn font-semibold'
                : 'text-[var(--sv-nav-text)]/80 hover:text-[var(--sv-nav-text)] hover:bg-[var(--sv-nav-hover)]'
            } ${collapsed ? 'justify-center px-2' : ''}`}
          >
            <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
            {!collapsed && <span className="truncate">{item.label}</span>}
          </button>
        );
      })}
    </nav>
  );

  return (
    <div className="min-h-screen flex bg-[var(--sv-bg)] text-[var(--sv-text)]">
      {/* Desktop / Tablet Sidebar */}
      <aside
        className={`hidden md:flex flex-col shrink-0 border-r border-[var(--sv-nav-border)] bg-[var(--sv-nav-bg)] text-[var(--sv-nav-text)] transition-[width,background-color,border-color] duration-200 ${
          sidebarCollapsed ? 'w-[76px]' : 'w-[260px]'
        }`}
      >
        <div className="h-16 px-4 flex items-center justify-between border-b border-[var(--sv-nav-border)]">
          {sidebarCollapsed ? (
            <TierLogo planId={profile.plan_id} plans={plans} size="sm" surface="nav" />
          ) : (
            <TierLogo planId={profile.plan_id} plans={plans} size="sm" showTierLabel surface="nav" />
          )}
          <button
            type="button"
            onClick={() => setSidebarCollapsed((v) => !v)}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="p-1.5 rounded-md text-[var(--sv-nav-text-muted)] hover:text-[var(--sv-nav-text)] hover:bg-[var(--sv-nav-hover)]"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>

        {renderNavList(sidebarCollapsed)}

        <div className="p-3 border-t border-[var(--sv-nav-border)] space-y-1">
          <button
            type="button"
            onClick={onReplaySplash}
            title={sidebarCollapsed ? 'Replay Splash' : undefined}
            className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-[var(--sv-nav-text)]/80 hover:text-[var(--sv-nav-text)] hover:bg-[var(--sv-nav-hover)] transition-colors ${
              sidebarCollapsed ? 'justify-center px-2' : ''
            }`}
          >
            <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
            {!sidebarCollapsed && <span className="truncate">Replay Splash</span>}
          </button>
          <button
            type="button"
            onClick={onSignOut}
            title={sidebarCollapsed ? 'Sign Out' : undefined}
            className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-[var(--sv-nav-text)]/80 hover:text-[var(--sv-error)] hover:bg-[var(--sv-error-bg)] transition-colors ${
              sidebarCollapsed ? 'justify-center px-2' : ''
            }`}
          >
            <LogOut className="w-4 h-4 shrink-0" aria-hidden="true" />
            {!sidebarCollapsed && <span className="truncate">Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Mobile Slide-Over Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            className="fixed inset-0 backdrop-blur-[2px]"
            style={{ backgroundColor: 'var(--sv-backdrop)' }}
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-72 max-w-[85vw] bg-[var(--sv-nav-bg)] text-[var(--sv-nav-text)] border-r border-[var(--sv-nav-border)] flex flex-col z-10">
            <div className="h-16 px-4 flex items-center justify-between border-b border-[var(--sv-nav-border)]">
              <TierLogo planId={profile.plan_id} plans={plans} size="sm" showTierLabel surface="nav" />
              <button
                type="button"
                onClick={() => setMobileOpen(false)}
                aria-label="Close navigation menu"
                className="p-2 rounded-lg text-[var(--sv-nav-text-muted)] hover:text-[var(--sv-nav-text)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {renderNavList(false, () => setMobileOpen(false))}
            <div className="p-3 border-t border-[var(--sv-nav-border)] space-y-1">
              <button
                type="button"
                onClick={() => {
                  setMobileOpen(false);
                  onReplaySplash();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-[var(--sv-nav-text)]/85 hover:bg-[var(--sv-nav-hover)]"
              >
                <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Replay Splash</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileOpen(false);
                  onSignOut();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-[var(--sv-error)] bg-[var(--sv-error-bg)]/70 hover:bg-[var(--sv-error-bg)]"
              >
                <LogOut className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Sign Out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 px-4 sm:px-6 border-b border-[var(--sv-nav-border)] bg-[var(--sv-nav-bg)] text-[var(--sv-nav-text)] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden p-2 rounded-lg text-[var(--sv-nav-text-muted)] hover:bg-[var(--sv-nav-hover)]"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="text-xs text-[var(--sv-nav-text-muted)] truncate">
                {APP_NAME} / {currentNav?.label ?? 'Dashboard'}
              </div>
              <h1 className="text-base sm:text-lg font-semibold text-[var(--sv-nav-text)] truncate font-display">
                {currentNav?.label ?? 'Dashboard'}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('device_backup')}
              className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                activeSection === 'device_backup'
                  ? 'sv-primary-btn'
                  : 'border border-[var(--sv-nav-border)] bg-[var(--sv-nav-hover)] text-[var(--sv-nav-text)] hover:opacity-90'
              }`}
            >
              <Laptop className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Complete Device Backup</span>
            </button>

            <div className="relative" ref={notifRef}>
              <button
                type="button"
                onClick={() => setNotifOpen((v) => !v)}
                aria-label="Open notifications"
                aria-expanded={notifOpen}
                className="relative p-2 rounded-lg text-[var(--sv-nav-text-muted)] hover:text-[var(--sv-nav-text)] hover:bg-[var(--sv-nav-hover)] transition-colors"
              >
                <Bell className="w-4 h-4" aria-hidden="true" />
                {unreadCount > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-[var(--sv-accent)] text-[var(--sv-accent-text)] text-[10px] font-bold flex items-center justify-center tabular-nums">
                    {unreadCount > 9 ? '9+' : unreadCount}
                  </span>
                )}
              </button>

              {notifOpen && (
                <div
                  role="dialog"
                  aria-label="Notifications"
                  className="absolute right-0 mt-2 w-80 max-w-[90vw] rounded-xl border border-[var(--sv-border)] bg-[var(--sv-surface-elevated)] text-[var(--sv-text)] shadow-xl z-50 overflow-hidden"
                >
                  <div className="px-4 py-3 border-b border-[var(--sv-border)] flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold font-display text-[var(--sv-heading)]">
                      Notifications &amp; Activity
                    </span>
                    {notifications.length > 0 && (
                      <button
                        type="button"
                        onClick={markNotificationsRead}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--sv-accent-link)] hover:underline"
                      >
                        <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Mark all read</span>
                      </button>
                    )}
                  </div>
                  <div className="max-h-80 overflow-y-auto divide-y divide-[var(--sv-border)]">
                    {notifications.length === 0 ? (
                      <div className="p-4 text-xs text-[var(--sv-text-secondary)] text-center">
                        No notifications or recent activity yet.
                      </div>
                    ) : (
                      notifications.map((n) => (
                        <button
                          key={n.id}
                          type="button"
                          onClick={() => {
                            setNotifOpen(false);
                            onNavigate(n.target);
                          }}
                          className="w-full text-left px-4 py-3 hover:bg-[var(--sv-surface-muted)]/70 transition-colors space-y-0.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`text-xs font-semibold capitalize truncate ${
                                n.tone === 'error'
                                  ? 'text-[var(--sv-error)]'
                                  : n.tone === 'warning'
                                    ? 'text-[var(--sv-warning)]'
                                    : 'text-[var(--sv-heading)]'
                              }`}
                            >
                              {n.title}
                            </span>
                            {n.ts > lastReadMs && (
                              <span className="w-2 h-2 rounded-full bg-[var(--sv-accent)] shrink-0" />
                            )}
                          </div>
                          <div className="text-[11px] text-[var(--sv-text-secondary)] truncate">
                            {n.detail}
                          </div>
                          <div className="text-[10px] text-[var(--sv-text-secondary)] tabular-nums">
                            {n.timeLabel}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <ThemeSelector value={themePreference} onChange={onSelectTheme} surface="nav" />

            <button
              type="button"
              onClick={() => onNavigate('svi')}
              className="sv-primary-btn hidden sm:inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0"
            >
              <BotMessageSquare className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Ask SVI</span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('plans')}
              className="flex items-center gap-2.5 px-2 py-1 rounded-lg hover:bg-[var(--sv-nav-hover)] transition-colors"
              title="Manage plan & tier"
            >
              <TierLogo planId={profile.plan_id} plans={plans} size="sm" surface="nav" />
              <div className="hidden lg:block text-left">
                <div className="text-xs font-semibold text-[var(--sv-nav-text)] leading-tight">
                  {profile.full_name}
                </div>
                <div className="text-[11px] text-[var(--sv-nav-text-muted)] font-medium leading-tight">
                  {currentPlan?.name} Plan
                </div>
              </div>
            </button>
          </div>
        </header>

        {legacyMigrationNotice && (
          <div
            role="status"
            className="px-4 sm:px-6 py-2.5 border-b border-[var(--sv-warning-fill)]/30 bg-[var(--sv-warning-bg)] text-[var(--sv-warning)] flex items-center justify-between gap-3 text-xs font-medium"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{legacyMigrationNotice}</span>
            </div>
            {onDismissLegacyNotice && (
              <button
                type="button"
                onClick={onDismissLegacyNotice}
                aria-label="Dismiss legacy migration notice"
                className="shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1400px] w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
