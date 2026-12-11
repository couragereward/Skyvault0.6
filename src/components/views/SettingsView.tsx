import { AlertTriangle, KeyRound, Save, Sliders, Trash2, UserCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatDateTime } from '../../lib/constants';
import type {
  AppSectionId,
  ThemePreference,
  UserSettingsRecord,
  WorkspacePayload,
} from '../../types/skyvault';
import { StatusBadge } from '../StatusBadge';
import { ThemeSelector } from '../ThemeSelector';
import { TierLogo } from '../TierLogo';

interface SettingsViewProps {
  workspace: WorkspacePayload;
  themePreference: ThemePreference;
  activeTheme: 'light' | 'dark' | 'aura';
  onUpdateTheme: (theme: ThemePreference) => Promise<unknown>;
  onUpdateProfile: (payload: { full_name: string }) => Promise<unknown>;
  onUpdateUserSettings?: (
    payload: Partial<
      Pick<
        UserSettingsRecord,
        'default_section' | 'email_notifications' | 'security_alerts' | 'compact_mode'
      >
    >,
  ) => Promise<unknown>;
  onChangePassword: (payload: { current_password: string; new_password: string }) => Promise<unknown>;
  onDeleteAccount: () => Promise<void>;
}

const THEME_METADATA: Record<
  'light' | 'dark' | 'aura',
  {
    name: string;
    modeLabel: string;
    description: string;
    swatches: Array<{ label: string; hex: string }>;
  }
> = {
  light: {
    name: 'Emerald Bloom',
    modeLabel: 'Light Mode',
    description: 'Soft pearl-white canvas with sage surfaces, crisp emerald actions, and deep forest typography.',
    swatches: [
      { label: 'Canvas', hex: '#F8FAF7' },
      { label: 'Surface', hex: '#E8F0E9' },
      { label: 'Accent', hex: '#059669' },
      { label: 'Highlight', hex: '#D1FAE5' },
    ],
  },
  dark: {
    name: 'Emerald Noir',
    modeLabel: 'Dark Mode',
    description: 'Deep forest-green canvas with rich emerald accents and soft lime highlights.',
    swatches: [
      { label: 'Canvas', hex: '#071C17' },
      { label: 'Surface', hex: '#142B25' },
      { label: 'Accent', hex: '#10B981' },
      { label: 'Highlight', hex: '#D9F99D' },
    ],
  },
  aura: {
    name: 'Emerald Aura',
    modeLabel: 'System Default',
    description: 'Independent signature palette blending Mist, Deep Jade navigation, Sage cards, Ocean Emerald buttons, and Muted Champagne accents.',
    swatches: [
      { label: 'Mist', hex: '#E5E9DC' },
      { label: 'Deep Jade', hex: '#123C38' },
      { label: 'Ocean Emerald', hex: '#2C7770' },
      { label: 'Sage', hex: '#B7C9AE' },
      { label: 'Champagne', hex: '#D5C59B' },
    ],
  },
};

export function SettingsView({
  workspace,
  themePreference,
  activeTheme,
  onUpdateTheme,
  onUpdateProfile,
  onUpdateUserSettings,
  onChangePassword,
  onDeleteAccount,
}: SettingsViewProps) {
  const currentMeta = THEME_METADATA[activeTheme];
  const [fullNameDraft, setFullNameDraft] = useState(workspace.profile.full_name);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const userSettings = workspace.user_settings;
  const [defaultSection, setDefaultSection] = useState<AppSectionId>(
    userSettings?.default_section ?? 'dashboard',
  );
  const [emailNotifications, setEmailNotifications] = useState(
    userSettings?.email_notifications ?? true,
  );
  const [securityAlerts, setSecurityAlerts] = useState(
    userSettings?.security_alerts ?? true,
  );
  const [compactMode, setCompactMode] = useState(userSettings?.compact_mode ?? false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordFeedback, setPasswordFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setFullNameDraft(workspace.profile.full_name);
  }, [workspace.profile.full_name]);

  useEffect(() => {
    if (!userSettings) return;
    setDefaultSection(userSettings.default_section);
    setEmailNotifications(userSettings.email_notifications);
    setSecurityAlerts(userSettings.security_alerts);
    setCompactMode(userSettings.compact_mode);
  }, [userSettings]);

  async function handleSaveUserSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!onUpdateUserSettings) return;
    setSettingsBusy(true);
    setSettingsFeedback(null);
    try {
      await onUpdateUserSettings({
        default_section: defaultSection,
        email_notifications: emailNotifications,
        security_alerts: securityAlerts,
        compact_mode: compactMode,
      });
      setSettingsFeedback({
        tone: 'success',
        text: 'Dashboard & notification preferences saved to your account.',
      });
    } catch (err) {
      setSettingsFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to save preferences',
      });
    } finally {
      setSettingsBusy(false);
    }
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = fullNameDraft.trim();
    if (trimmed.length < 2) {
      setProfileFeedback({ tone: 'error', text: 'Full name must be at least 2 characters.' });
      return;
    }
    setProfileBusy(true);
    setProfileFeedback(null);
    try {
      await onUpdateProfile({ full_name: trimmed });
      setProfileFeedback({ tone: 'success', text: 'Profile display name saved across your account.' });
    } catch (err) {
      setProfileFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to save profile',
      });
    } finally {
      setProfileBusy(false);
    }
  }

  async function handleSavePassword(e: React.FormEvent) {
    e.preventDefault();
    setPasswordFeedback(null);
    if (
      newPassword.length < 8 ||
      newPassword.length > 128 ||
      !/[a-zA-Z]/.test(newPassword) ||
      !/\d/.test(newPassword)
    ) {
      setPasswordFeedback({
        tone: 'error',
        text: 'New password must be 8–128 characters and include at least one letter and one number.',
      });
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordFeedback({ tone: 'error', text: 'New passwords do not match.' });
      return;
    }
    setPasswordBusy(true);
    try {
      await onChangePassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordFeedback({
        tone: 'success',
        text: 'Password updated successfully. Use your new password on your next sign-in.',
      });
    } catch (err) {
      setPasswordFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to update password',
      });
    } finally {
      setPasswordBusy(false);
    }
  }

  async function handleConfirmDeleteAccount() {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await onDeleteAccount();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Unable to delete account');
      setDeleteBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Unified Icon-Only Emerald Theme Selector */}
      <section className="sv-hero-card rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <h2 className="text-base font-semibold font-display text-[var(--sv-heading)]">
              Appearance — {currentMeta.name}
            </h2>
            <p className="text-xs text-[var(--sv-text-secondary)]">
              {currentMeta.modeLabel} · {currentMeta.description}
            </p>
          </div>

          <ThemeSelector
            value={themePreference}
            onChange={(theme) => void onUpdateTheme(theme)}
          />
        </div>

        <div className="pt-3 border-t border-[var(--sv-border)] flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--sv-text-secondary)]">
            <span className="font-medium text-[var(--sv-heading)]">Active Palette</span>
            <div className="flex items-center gap-2">
              {currentMeta.swatches.map((swatch) => (
                <div key={swatch.hex} className="inline-flex items-center gap-1.5">
                  <span
                    className="w-4 h-4 rounded border border-[var(--sv-border)]"
                    style={{ backgroundColor: swatch.hex }}
                    title={`${swatch.label} (${swatch.hex})`}
                  />
                  <span className="font-mono text-[11px]">{swatch.hex}</span>
                </div>
              ))}
            </div>
          </div>

          <span className="text-xs text-[var(--sv-text-secondary)]">
            Saved automatically across sessions
          </span>
        </div>
      </section>

      {/* Profile & Tier Overview */}
      <section className="sv-card rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <TierLogo planId={workspace.profile.plan_id} plans={workspace.plans} size="lg" />
          <div>
            <div className="text-base font-semibold font-display text-[var(--sv-heading)]">
              {workspace.profile.full_name}
            </div>
            <div className="text-xs text-[var(--sv-text-secondary)]">{workspace.profile.email}</div>
            <div className="text-xs text-[var(--sv-accent-link)] font-medium mt-1">
              User ID: <span className="font-mono">{workspace.profile.user_id}</span> · Role:{' '}
              <span className="uppercase font-semibold">{workspace.profile.role}</span> · Accounts:{' '}
              <span className="tabular-nums">
                {workspace.entitlements.connected_accounts_count}/{workspace.entitlements.max_cloud_accounts}
              </span>
            </div>
          </div>
        </div>
        <StatusBadge
          tone={workspace.mode === 'supabase' ? 'success' : 'warning'}
          label={
            workspace.mode === 'supabase'
              ? 'Live Supabase Auth Connected'
              : 'Supabase Configuration Required'
          }
        />
      </section>

      {/* Account Profile & Password Management */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form onSubmit={handleSaveProfile} className="sv-card rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <UserCheck className="w-4 h-4 text-[var(--sv-accent-link)]" aria-hidden="true" />
            <h3 className="text-sm font-semibold font-display text-[var(--sv-heading)]">
              Account Profile Details
            </h3>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label htmlFor="settings-full-name" className="block font-medium mb-1">
                Full Name
              </label>
              <input
                id="settings-full-name"
                type="text"
                required
                minLength={2}
                value={fullNameDraft}
                onChange={(e) => setFullNameDraft(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
              />
            </div>

            <div>
              <label htmlFor="settings-email" className="block font-medium mb-1">
                Registered Email Address
              </label>
              <input
                id="settings-email"
                type="email"
                readOnly
                value={workspace.profile.email}
                className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-bg)] text-sm text-[var(--sv-text-secondary)]"
              />
            </div>
          </div>

          {profileFeedback && (
            <div
              role="status"
              className={`rounded-lg border px-3 py-2 text-xs font-medium ${
                profileFeedback.tone === 'success'
                  ? 'border-[var(--sv-success-fill)]/30 bg-[var(--sv-success-bg)] text-[var(--sv-success)]'
                  : 'border-[var(--sv-error-fill)]/30 bg-[var(--sv-error-bg)] text-[var(--sv-error)]'
              }`}
            >
              {profileFeedback.text}
            </div>
          )}

          <button
            type="submit"
            disabled={profileBusy}
            className="sv-primary-btn inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{profileBusy ? 'Saving...' : 'Save Profile'}</span>
          </button>
        </form>

        <form onSubmit={handleSavePassword} className="sv-card rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[var(--sv-accent-link)]" aria-hidden="true" />
            <h3 className="text-sm font-semibold font-display text-[var(--sv-heading)]">
              Change Password
            </h3>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label htmlFor="settings-current-password" className="block font-medium mb-1">
                Current Password
              </label>
              <input
                id="settings-current-password"
                type="password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                autoComplete="current-password"
                className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="settings-new-password" className="block font-medium mb-1">
                  New Password
                </label>
                <input
                  id="settings-new-password"
                  type="password"
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
                />
              </div>
              <div>
                <label htmlFor="settings-confirm-password" className="block font-medium mb-1">
                  Confirm New Password
                </label>
                <input
                  id="settings-confirm-password"
                  type="password"
                  required
                  minLength={8}
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
                />
              </div>
            </div>
          </div>

          {passwordFeedback && (
            <div
              role="status"
              className={`rounded-lg border px-3 py-2 text-xs font-medium ${
                passwordFeedback.tone === 'success'
                  ? 'border-[var(--sv-success-fill)]/30 bg-[var(--sv-success-bg)] text-[var(--sv-success)]'
                  : 'border-[var(--sv-error-fill)]/30 bg-[var(--sv-error-bg)] text-[var(--sv-error)]'
              }`}
            >
              {passwordFeedback.text}
            </div>
          )}

          <button
            type="submit"
            disabled={passwordBusy}
            className="sv-primary-btn inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-60"
          >
            <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{passwordBusy ? 'Updating...' : 'Update Password'}</span>
          </button>
        </form>
      </section>

      {/* Persistent Dashboard & Notification Preferences */}
      <form onSubmit={handleSaveUserSettings} className="sv-card rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-[var(--sv-accent-link)]" aria-hidden="true" />
            <h3 className="text-sm font-semibold font-display text-[var(--sv-heading)]">
              Dashboard & Notification Preferences
            </h3>
          </div>
          <span className="text-xs text-[var(--sv-text-secondary)]">
            Saved per user in Supabase
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div>
            <label htmlFor="settings-default-section" className="block font-medium mb-1">
              Default Landing Section After Sign-In
            </label>
            <select
              id="settings-default-section"
              value={defaultSection}
              onChange={(e) => setDefaultSection(e.target.value as AppSectionId)}
              className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)]"
            >
              <option value="dashboard">Dashboard Overview</option>
              <option value="discover">Discover Storage</option>
              <option value="accounts">Cloud Accounts</option>
              <option value="drawers">Storage Drawers</option>
              <option value="plans">Plans & Billing</option>
              <option value="settings">Settings</option>
            </select>
          </div>

          <div className="space-y-2.5 pt-1">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={emailNotifications}
                onChange={(e) => setEmailNotifications(e.target.checked)}
                className="rounded border-[var(--sv-border)]"
              />
              <span className="text-[var(--sv-text)] font-medium">
                Email notifications for account & billing updates
              </span>
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={securityAlerts}
                onChange={(e) => setSecurityAlerts(e.target.checked)}
                className="rounded border-[var(--sv-border)]"
              />
              <span className="text-[var(--sv-text)] font-medium">
                Security alerts for sign-in & password activity
              </span>
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={compactMode}
                onChange={(e) => setCompactMode(e.target.checked)}
                className="rounded border-[var(--sv-border)]"
              />
              <span className="text-[var(--sv-text)] font-medium">
                Compact dashboard card layout
              </span>
            </label>
          </div>
        </div>

        {settingsFeedback && (
          <div
            role="status"
            className={`rounded-lg border px-3 py-2 text-xs font-medium ${
              settingsFeedback.tone === 'success'
                ? 'border-[var(--sv-success-fill)]/30 bg-[var(--sv-success-bg)] text-[var(--sv-success)]'
                : 'border-[var(--sv-error-fill)]/30 bg-[var(--sv-error-bg)] text-[var(--sv-error)]'
            }`}
          >
            {settingsFeedback.text}
          </div>
        )}

        <button
          type="submit"
          disabled={settingsBusy}
          className="sv-primary-btn inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-60"
        >
          <Save className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{settingsBusy ? 'Saving...' : 'Save Preferences'}</span>
        </button>
      </form>

      {/* Service & Integration Status */}
      <section className="sv-card rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[var(--sv-border)]">
          <h3 className="text-base font-semibold font-display text-[var(--sv-heading)]">
            Platform Services & Integration Status
          </h3>
          <p className="text-xs text-[var(--sv-text-secondary)]">
            {workspace.mode === 'supabase'
              ? 'Live Supabase Auth and persistent user workspace status alongside initial-launch gated integrations.'
              : 'Live status of platform authentication, persistence, payment gateways, and gated storage services.'}
          </p>
        </div>
        <div className="divide-y divide-[var(--sv-border)]">
          {workspace.integrations.map((item) => {
            const tone = item.state === 'IMPLEMENTED' ? 'success' : 'neutral';
            const label =
              item.state === 'IMPLEMENTED'
                ? 'Active'
                : item.state === 'ANDROID_APP'
                  ? 'Android Companion'
                  : 'Temporarily Unavailable';
            return (
              <div
                key={item.key}
                className="p-4 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-0.5 max-w-2xl">
                  <div className="text-sm font-medium text-[var(--sv-text)]">{item.name}</div>
                  <div className="text-xs text-[var(--sv-text-secondary)]">{item.detail}</div>
                </div>
                <StatusBadge compact tone={tone} label={label} />
              </div>
            );
          })}
        </div>
      </section>

      {/* Audit Log */}
      <section className="sv-card rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[var(--sv-border)]">
          <h3 className="text-base font-semibold font-display text-[var(--sv-heading)]">
            Security & Activity Audit Log
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[var(--sv-border)] text-xs text-[var(--sv-text-secondary)]">
                <th className="py-2.5 px-4 font-medium">Actor</th>
                <th className="py-2.5 px-3 font-medium">Action</th>
                <th className="py-2.5 px-3 font-medium">Resource</th>
                <th className="py-2.5 px-4 font-medium text-right">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--sv-border)] text-xs">
              {workspace.audit_log.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-6 px-4 text-xs text-[var(--sv-text-secondary)]">
                    No activity recorded yet.
                  </td>
                </tr>
              ) : (
                workspace.audit_log.slice(0, 15).map((entry) => (
                  <tr key={entry.id} className="hover:bg-[var(--sv-surface-muted)]/60">
                    <td className="py-2.5 px-4 font-mono">{entry.actor}</td>
                    <td className="py-2.5 px-3 font-medium text-[var(--sv-text)]">{entry.action}</td>
                    <td className="py-2.5 px-3 font-mono text-[var(--sv-text-secondary)]">
                      {entry.resource_type}
                    </td>
                    <td className="py-2.5 px-4 text-right tabular-nums text-[var(--sv-text-secondary)]">
                      {formatDateTime(entry.created_at)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Account Deletion */}
      <section className="sv-card rounded-xl border-[var(--sv-error)]/40 p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1 max-w-2xl">
          <div className="flex items-center gap-2 text-sm font-semibold font-display text-[var(--sv-error)]">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Delete Sky Vault Account</span>
          </div>
          <p className="text-xs text-[var(--sv-text-secondary)]">
            Permanently removes your Sky Vault user account, profile, preferences, and saved dashboard workspace data.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setConfirmPhrase('');
            setDeleteError(null);
            setShowDeleteConfirm(true);
          }}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold text-[var(--sv-error)] border border-[var(--sv-error)]/40 bg-[var(--sv-error-bg)]/60 hover:bg-[var(--sv-error-bg)]"
        >
          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Delete Account</span>
        </button>
      </section>

      {showDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 backdrop-blur-[2px] flex items-center justify-center p-4"
          style={{ backgroundColor: 'var(--sv-backdrop)' }}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="delete-account-title"
        >
          <div className="sv-card w-full max-w-md rounded-2xl border-[var(--sv-error)]/40 p-6 space-y-4">
            <h3
              id="delete-account-title"
              className="text-base font-bold font-display text-[var(--sv-error)]"
            >
              Permanently Delete Account?
            </h3>
            <p className="text-xs text-[var(--sv-text-secondary)] leading-relaxed">
              This will immediately delete your Sky Vault profile, encrypted storage credentials, unified pooled index, and native Sky Vault storage bytes. Your files inside external storage providers will remain untouched.
            </p>
            <div className="space-y-1">
              <label className="block text-xs font-medium text-[var(--sv-text)]">
                Type <code className="font-mono font-bold">DELETE</code> to confirm
              </label>
              <input
                type="text"
                value={confirmPhrase}
                onChange={(e) => setConfirmPhrase(e.target.value)}
                placeholder="DELETE"
                className="w-full px-3 py-2 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm font-mono text-[var(--sv-text)]"
              />
            </div>
            {deleteError && (
              <div className="text-xs text-[var(--sv-error)]">{deleteError}</div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="px-4 py-2 rounded-lg text-xs font-medium border border-[var(--sv-border)] bg-[var(--sv-input-bg)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleteBusy || confirmPhrase.trim() !== 'DELETE'}
                onClick={() => void handleConfirmDeleteAccount()}
                className="px-4 py-2 rounded-lg text-xs font-semibold bg-[var(--sv-error-fill)] text-white disabled:opacity-50"
              >
                {deleteBusy ? 'Deleting...' : 'Delete Forever'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
