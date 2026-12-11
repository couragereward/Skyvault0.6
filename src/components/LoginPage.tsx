import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  Mail,
  RotateCcw,
  ShieldCheck,
  User,
  UserPlus,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { APP_NAME } from '../lib/constants';
import { getSupabaseClient } from '../lib/supabase';
import type { ThemePreference } from '../types/skyvault';
import { SilverBrandLogo } from './SilverBrandLogo';
import { ThemeSelector } from './ThemeSelector';

interface LoginPageProps {
  mode: 'demo' | 'supabase';
  themePreference: ThemePreference;
  supabaseRecoveryMode?: boolean;
  onClearSupabaseRecovery?: () => void;
  onSelectTheme: (theme: ThemePreference) => void;
  onLogin: (payload: {
    email: string;
    password: string;
  }) => Promise<{ role?: 'user' | 'admin'; is_admin?: boolean } | unknown>;
  onSupabaseSession?: (accessToken: string) => Promise<unknown>;
  onAuthenticated: (email: string) => void;
  onAdminAuthenticated: () => void;
  onReplaySplash: () => void;
}

type AuthTab = 'signin' | 'signup';
type RecoveryStep = 'none' | 'request' | 'supabase_update';

export function LoginPage({
  mode,
  themePreference,
  supabaseRecoveryMode = false,
  onClearSupabaseRecovery,
  onSelectTheme,
  onLogin,
  onSupabaseSession,
  onAuthenticated,
  onAdminAuthenticated,
  onReplaySplash,
}: LoginPageProps) {
  const [authTab, setAuthTab] = useState<AuthTab>('signin');
  const [userRecoveryStep, setUserRecoveryStep] = useState<RecoveryStep>(
    supabaseRecoveryMode ? 'supabase_update' : 'none',
  );

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);

  const [errorText, setErrorText] = useState<string | null>(null);
  const [successText, setSuccessText] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const activeSupabaseClient = getSupabaseClient();
  const supabaseReady = Boolean(activeSupabaseClient);

  useEffect(() => {
    if (supabaseRecoveryMode) {
      setAuthTab('signin');
      setUserRecoveryStep('supabase_update');
      setErrorText(null);
      setSuccessText('Recovery link verified. Enter a new password for your account.');
    }
  }, [supabaseRecoveryMode]);

  function clearRecoveryFields() {
    setNewPassword('');
    setConfirmNewPassword('');
    setShowNewPassword(false);
  }

  function switchTab(next: AuthTab) {
    setAuthTab(next);
    setUserRecoveryStep('none');
    setErrorText(null);
    setSuccessText(null);
    setShowPassword(false);
    setShowConfirmPassword(false);
    clearRecoveryFields();
  }

  function validatePasswordStrength(value: string): string | null {
    if (value.length < 8 || value.length > 128 || !/[a-zA-Z]/.test(value) || !/\d/.test(value)) {
      return 'Password must be 8–128 characters and include at least one letter and one number.';
    }
    return null;
  }

  function formatSupabaseAuthError(message: string): string {
    const lower = message.toLowerCase();
    if (
      lower.includes('invalid path specified in request url') ||
      lower.includes('requested path is invalid')
    ) {
      return 'Invalid Supabase Project URL path. Ensure VITE_SUPABASE_URL / SUPABASE_URL is set to the root https://<project-ref>.supabase.co URL without /rest/v1 or /auth/v1.';
    }
    if (lower.includes('email not confirmed')) {
      return 'Please verify your email address using the confirmation link in your inbox before signing in.';
    }
    return message;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrorText(null);
    setSuccessText(null);

    /* ==================== USER FORGOT / RESET FLOWS ==================== */
    if (authTab === 'signin' && userRecoveryStep === 'supabase_update') {
      const pwErr = validatePasswordStrength(newPassword);
      if (pwErr) {
        setErrorText(pwErr);
        return;
      }
      if (newPassword !== confirmNewPassword) {
        setErrorText('Passwords do not match.');
        return;
      }
      if (!activeSupabaseClient) {
        setErrorText('Supabase authentication is not configured.');
        return;
      }
      setSubmitting(true);
      try {
        const { error } = await activeSupabaseClient.auth.updateUser({ password: newPassword });
        if (error) throw new Error(error.message);
        clearRecoveryFields();
        setUserRecoveryStep('none');
        onClearSupabaseRecovery?.();
        setSuccessText('Your password has been updated. Sign in with your new password.');
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Unable to update password');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (authTab === 'signin' && userRecoveryStep === 'request') {
      const trimmedRecovery = recoveryEmail.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedRecovery)) {
        setErrorText('Enter a valid email address.');
        return;
      }
      const client = getSupabaseClient();
      if (!client) {
        setErrorText(
          'Password reset requires Supabase Authentication configuration (SUPABASE_URL and SUPABASE_ANON_KEY).',
        );
        return;
      }
      setSubmitting(true);
      try {
        const { error } = await client.auth.resetPasswordForEmail(trimmedRecovery, {
          redirectTo: window.location.origin,
        });
        if (error) throw new Error(formatSupabaseAuthError(error.message));
        setSuccessText(
          'If an account exists for that email, a password reset link has been sent to your inbox.',
        );
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Unable to send reset request');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    /* ==================== STANDARD USER SIGN IN / SIGN UP ==================== */
    const trimmedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setErrorText('Enter a valid email address.');
      return;
    }

    if (authTab === 'signup') {
      const client = getSupabaseClient();
      if (!client) {
        setErrorText(
          'Account registration requires VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (or backend SUPABASE_URL and SUPABASE_ANON_KEY) to be configured.',
        );
        return;
      }
      const trimmedName = fullName.trim().replace(/\s+/g, ' ');
      if (trimmedName.length < 2 || trimmedName.length > 80) {
        setErrorText('Enter your full name (2 to 80 characters).');
        return;
      }
      const pwErr = validatePasswordStrength(password);
      if (pwErr) {
        setErrorText(pwErr);
        return;
      }
      if (password !== confirmPassword) {
        setErrorText('Passwords do not match.');
        return;
      }

      setSubmitting(true);
      try {
        const { data, error } = await client.auth.signUp({
          email: trimmedEmail,
          password,
          options: {
            data: {
              full_name: trimmedName,
              theme_preference: themePreference,
            },
            emailRedirectTo: window.location.origin,
          },
        });
        if (error) {
          throw new Error(formatSupabaseAuthError(error.message));
        }
        if (!data.user) {
          throw new Error('Registration did not return a user record. Please try again.');
        }
        // Supabase returns empty identities on duplicate signup when email confirmation is enabled
        if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
          throw new Error(
            'An account with this email address already exists. Please sign in or reset your password.',
          );
        }
        if (!data.session?.access_token) {
          setSuccessText(
            'Account created! Please check your email inbox and verify your email address before signing in to access your dashboard.',
          );
          setAuthTab('signin');
          setPassword('');
          setConfirmPassword('');
          return;
        }
        if (onSupabaseSession) {
          await onSupabaseSession(data.session.access_token);
        }
        onAuthenticated(trimmedEmail);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Unable to create account');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!password || password.length < 6) {
      setErrorText('Password must be at least 6 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const client = getSupabaseClient();
      if (client) {
        const { data, error } = await client.auth.signInWithPassword({
          email: trimmedEmail,
          password,
        });
        if (error) {
          // Check restricted server admin login before surfacing Supabase error
          try {
            const adminRes = (await onLogin({ email: trimmedEmail, password })) as {
              role?: 'user' | 'admin';
              is_admin?: boolean;
            } | null;
            if (adminRes?.is_admin || adminRes?.role === 'admin') {
              onAdminAuthenticated();
              return;
            }
          } catch {
            // Fall through to Supabase auth error message
          }
          throw new Error(formatSupabaseAuthError(error.message));
        }
        if (!data.session?.access_token) {
          throw new Error(
            'Sign-in did not establish an active session. Please verify your email or try again.',
          );
        }
        if (onSupabaseSession) {
          await onSupabaseSession(data.session.access_token);
        }
        onAuthenticated(trimmedEmail);
      } else {
        // Without Supabase client config, only restricted admin sign-in is permitted
        const loginRes = (await onLogin({ email: trimmedEmail, password })) as {
          role?: 'user' | 'admin';
          is_admin?: boolean;
        } | null;
        if (loginRes?.is_admin || loginRes?.role === 'admin') {
          onAdminAuthenticated();
        } else {
          throw new Error(
            'Supabase Authentication is not configured. Add SUPABASE_URL and SUPABASE_ANON_KEY (or VITE_SUPABASE_*) to sign in.',
          );
        }
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Unable to sign in');
    } finally {
      setSubmitting(false);
    }
  }

  const headerTitle =
    authTab === 'signup'
      ? `Create your ${APP_NAME} account`
      : userRecoveryStep !== 'none'
        ? 'Reset Your Password'
        : `Sign in to ${APP_NAME}`;

  const headerSubtitle =
    authTab === 'signup'
      ? 'Starts on Free · Personal Sky Vault workspace & dashboard'
      : userRecoveryStep === 'request'
        ? 'Enter the email address for your Sky Vault account to request a password reset link.'
        : userRecoveryStep === 'supabase_update'
          ? 'Choose a strong new password for your Supabase Sky Vault account.'
          : mode === 'supabase' && supabaseReady
            ? 'Authenticate securely with your Supabase Sky Vault account.'
            : 'Supabase Authentication configuration is required for standard accounts.';

  return (
    <div
      className="min-h-screen w-full bg-[var(--sv-bg)] text-[var(--sv-text)] flex flex-col justify-between p-4 sm:p-6"
      style={{ backgroundImage: 'var(--sv-ambient-glow)' }}
    >
      {/* Top Utility Row */}
      <header className="max-w-5xl w-full mx-auto flex flex-wrap items-center justify-between gap-4">
        <button
          type="button"
          onClick={onReplaySplash}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-[var(--sv-text-secondary)] hover:text-[var(--sv-heading)] hover:bg-[var(--sv-surface)] border border-transparent hover:border-[var(--sv-border)] transition-colors whitespace-nowrap shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Replay Splash</span>
        </button>

        {/* Icon-Only Theme Selector */}
        <ThemeSelector value={themePreference} onChange={onSelectTheme} />
      </header>

      {/* Main Centered Auth Card + Silver Brand Showcase */}
      <main className="max-w-md w-full mx-auto my-8 space-y-6">
        <div className="flex flex-col items-center text-center">
          <SilverBrandLogo size="lg" />
        </div>

        <section className="sv-card rounded-2xl p-6 sm:p-7 space-y-5">
          {/* Segmented Mode Switcher: Sign In | Create Account */}
          <div
            role="tablist"
            aria-label="Authentication mode"
            className="grid grid-cols-2 p-1 rounded-lg bg-[var(--sv-input-bg)] border border-[var(--sv-border)]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={authTab === 'signin'}
              onClick={() => switchTab('signin')}
              className={`px-2 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                authTab === 'signin'
                  ? 'bg-[var(--sv-accent)] text-[var(--sv-accent-text)] font-semibold'
                  : 'text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authTab === 'signup'}
              onClick={() => switchTab('signup')}
              className={`px-2 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                authTab === 'signup'
                  ? 'bg-[var(--sv-accent)] text-[var(--sv-accent-text)] font-semibold'
                  : 'text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]'
              }`}
            >
              Create Account
            </button>
          </div>

          <div className="space-y-1">
            <h1 className="text-xl font-bold font-display text-[var(--sv-heading)]">
              {headerTitle}
            </h1>
            <p className="text-xs text-[var(--sv-text-secondary)]">{headerSubtitle}</p>
          </div>

          {!supabaseReady && (
            <div
              role="note"
              className="rounded-lg border border-[var(--sv-warning-fill)]/40 bg-[var(--sv-warning-bg)] px-3 py-2.5 text-xs text-[var(--sv-warning)] flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Supabase configuration required: add{' '}
                <code className="font-mono">SUPABASE_URL</code> and{' '}
                <code className="font-mono">SUPABASE_ANON_KEY</code> (or{' '}
                <code className="font-mono">VITE_SUPABASE_URL</code> /{' '}
                <code className="font-mono">VITE_SUPABASE_ANON_KEY</code>) to enable account
                registration, sign-in, and password reset.
              </span>
            </div>
          )}

          {errorText && (
            <div
              role="alert"
              className="rounded-lg border border-[var(--sv-error)]/30 bg-[var(--sv-error-bg)] px-3 py-2 text-xs text-[var(--sv-error)]"
            >
              {errorText}
            </div>
          )}

          {successText && (
            <div
              role="status"
              className="rounded-lg border border-[var(--sv-success)]/30 bg-[var(--sv-success-bg)] px-3 py-2 text-xs text-[var(--sv-success)] flex items-start gap-2"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{successText}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {authTab === 'signin' && userRecoveryStep !== 'none' ? (
              /* ==================== USER FORGOT PASSWORD FORMS ==================== */
              <>
                {userRecoveryStep !== 'supabase_update' && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="user-recovery-email"
                      className="block text-xs font-medium text-[var(--sv-text)]"
                    >
                      Account Email Address
                    </label>
                    <div className="relative">
                      <Mail
                        className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
                        aria-hidden="true"
                      />
                      <input
                        id="user-recovery-email"
                        type="email"
                        autoComplete="email"
                        value={recoveryEmail}
                        onChange={(e) => setRecoveryEmail(e.target.value)}
                        placeholder="name@domain.com"
                        className="w-full pl-9 pr-3 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                      />
                    </div>
                  </div>
                )}

                {userRecoveryStep === 'supabase_update' && (
                  <>
                    <div className="space-y-1.5">
                      <label
                        htmlFor="user-new-password"
                        className="block text-xs font-medium text-[var(--sv-text)]"
                      >
                        New Password
                      </label>
                      <div className="relative">
                        <Lock
                          className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
                          aria-hidden="true"
                        />
                        <input
                          id="user-new-password"
                          type={showNewPassword ? 'text' : 'password'}
                          autoComplete="new-password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          placeholder="Minimum 8 chars (letter + number)"
                          className="w-full pl-9 pr-10 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowNewPassword((v) => !v)}
                          aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]"
                        >
                          {showNewPassword ? (
                            <EyeOff className="w-4 h-4" aria-hidden="true" />
                          ) : (
                            <Eye className="w-4 h-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="user-confirm-new-password"
                        className="block text-xs font-medium text-[var(--sv-text)]"
                      >
                        Confirm New Password
                      </label>
                      <input
                        id="user-confirm-new-password"
                        type={showNewPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={confirmNewPassword}
                        onChange={(e) => setConfirmNewPassword(e.target.value)}
                        placeholder="Re-enter your new password"
                        className="w-full px-3 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                      />
                    </div>
                  </>
                )}

                <button
                  type="submit"
                  disabled={submitting || !supabaseReady}
                  className="sv-primary-btn w-full min-h-[44px] inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
                >
                  <span>
                    {submitting
                      ? 'Processing...'
                      : userRecoveryStep === 'request'
                        ? 'Send Reset Link'
                        : 'Update Password'}
                  </span>
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </button>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setErrorText(null);
                      setSuccessText(null);
                      clearRecoveryFields();
                      onClearSupabaseRecovery?.();
                      setUserRecoveryStep('none');
                    }}
                    className="inline-flex items-center gap-1 font-medium text-[var(--sv-text-secondary)] hover:text-[var(--sv-heading)]"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Back to Sign In</span>
                  </button>
                </div>
              </>
            ) : (
              /* ==================== STANDARD SIGN IN / SIGN UP ==================== */
              <>
                {authTab === 'signup' && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="signup-full-name"
                      className="block text-xs font-medium text-[var(--sv-text)]"
                    >
                      Full Name
                    </label>
                    <div className="relative">
                      <User
                        className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
                        aria-hidden="true"
                      />
                      <input
                        id="signup-full-name"
                        type="text"
                        autoComplete="name"
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="Your full name"
                        className="w-full pl-9 pr-3 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                      />
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label
                    htmlFor="auth-email"
                    className="block text-xs font-medium text-[var(--sv-text)]"
                  >
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail
                      className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
                      aria-hidden="true"
                    />
                    <input
                      id="auth-email"
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="name@domain.com"
                      className="w-full pl-9 pr-3 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="auth-password"
                      className="block text-xs font-medium text-[var(--sv-text)]"
                    >
                      Password
                    </label>
                    <div className="flex items-center gap-3">
                      {authTab === 'signin' && (
                        <button
                          type="button"
                          onClick={() => {
                            setErrorText(null);
                            setSuccessText(null);
                            setRecoveryEmail(email);
                            clearRecoveryFields();
                            setUserRecoveryStep('request');
                          }}
                          className="text-xs font-medium text-[var(--sv-accent-link)] hover:underline whitespace-nowrap"
                        >
                          Forgot password?
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="relative">
                    <Lock
                      className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
                      aria-hidden="true"
                    />
                    <input
                      id="auth-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete={authTab === 'signup' ? 'new-password' : 'current-password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={
                        authTab === 'signup' ? 'Minimum 8 characters' : 'Enter your password'
                      }
                      className="w-full pl-9 pr-10 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]"
                    >
                      {showPassword ? (
                        <EyeOff className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <Eye className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  {authTab === 'signup' && (
                    <p className="text-[11px] text-[var(--sv-text-secondary)]">
                      Use at least 8 characters with both letters and numbers.
                    </p>
                  )}
                </div>

                {authTab === 'signup' && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="signup-confirm-password"
                      className="block text-xs font-medium text-[var(--sv-text)]"
                    >
                      Confirm Password
                    </label>
                    <div className="relative">
                      <Lock
                        className="w-4 h-4 text-[var(--sv-text-secondary)] absolute left-3 top-1/2 -translate-y-1/2"
                        aria-hidden="true"
                      />
                      <input
                        id="signup-confirm-password"
                        type={showConfirmPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Re-enter your password"
                        className="w-full pl-9 pr-10 py-2.5 rounded-lg border border-[var(--sv-border)] bg-[var(--sv-input-bg)] text-sm text-[var(--sv-text)] placeholder:text-[var(--sv-text-secondary)]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((v) => !v)}
                        aria-label={
                          showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                        }
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-[var(--sv-text-secondary)] hover:text-[var(--sv-text)]"
                      >
                        {showConfirmPassword ? (
                          <EyeOff className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <Eye className="w-4 h-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="sv-primary-btn w-full min-h-[44px] inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
                >
                  {authTab === 'signup' ? (
                    <>
                      <UserPlus className="w-4 h-4" aria-hidden="true" />
                      <span>{submitting ? 'Creating account...' : 'Create Account'}</span>
                    </>
                  ) : (
                    <>
                      <span>{submitting ? 'Signing in...' : 'Sign In to Vault'}</span>
                      <ArrowRight className="w-4 h-4" aria-hidden="true" />
                    </>
                  )}
                </button>
              </>
            )}
          </form>

          <div className="pt-3 border-t border-[var(--sv-border)] space-y-2.5">
            <div className="text-center text-xs text-[var(--sv-text-secondary)]">
              {authTab === 'signin' ? (
                <>
                  New to {APP_NAME}?{' '}
                  <button
                    type="button"
                    onClick={() => switchTab('signup')}
                    className="font-semibold text-[var(--sv-accent-link)] hover:underline"
                  >
                    Create an account
                  </button>
                </>
              ) : (
                <>
                  Already have an account?{' '}
                  <button
                    type="button"
                    onClick={() => switchTab('signin')}
                    className="font-semibold text-[var(--sv-accent-link)] hover:underline"
                  >
                    Sign in
                  </button>
                </>
              )}
            </div>

            <div className="flex items-center gap-2 text-xs text-[var(--sv-text-secondary)]">
              <ShieldCheck
                className="w-4 h-4 text-[var(--sv-accent-link)] shrink-0"
                aria-hidden="true"
              />
              <span>
                Authentication and session persistence are secured via Supabase Auth; per-user profiles and dashboard data are isolated with Row Level Security.
              </span>
            </div>
          </div>
        </section>
      </main>

      <footer className="max-w-5xl w-full mx-auto text-center text-xs text-[var(--sv-text-secondary)]">
        {APP_NAME} · Personal Vault Workspace & Dashboard
      </footer>
    </div>
  );
}
