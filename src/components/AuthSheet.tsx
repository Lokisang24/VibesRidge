import React, { useEffect, useState } from 'react';
import { ArrowLeft, MailCheck, ShieldCheck, X } from 'lucide-react';
import { apiFetch, setAuthToken } from '../lib/api';
import { t } from '../i18n/en';
import type { UserProfile } from '../types';
import type { LegalDocType } from './LegalModal';
import { PasswordInput } from './PasswordInput';

interface AuthSheetProps {
  open: boolean;
  initialMode?: 'login' | 'register' | 'admin';
  onClose: () => void;
  onSuccess: (user: UserProfile) => void;
  onOpenLegal: (doc: LegalDocType) => void;
}

export const AuthSheet: React.FC<AuthSheetProps> = ({
  open,
  initialMode = 'login',
  onClose,
  onSuccess,
  onOpenLegal,
}) => {
  const [mode, setMode] = useState<'login' | 'register' | 'admin' | 'forgot'>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [mobileNumber, setMobileNumber] = useState('');
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    setMode(initialMode);
    setError('');
    setRecoveryNotice('');
    setShowPassword(false);
  }, [initialMode, open]);

  if (!open) return null;

  const switchMode = (nextMode: 'login' | 'register' | 'admin' | 'forgot') => {
    setMode(nextMode);
    setError('');
    setRecoveryNotice('');
    setShowPassword(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setRecoveryNotice('');
    setLoading(true);
    try {
      if (mode === 'forgot') {
        const res = await apiFetch<{ ok: boolean; message: string }>('/api/auth/forgot-password', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        setRecoveryNotice(
          res.message ||
            'If an eligible account matches that email address, a password reset link has been sent.'
        );
      } else if (mode === 'login') {
        const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });
        setAuthToken(res.token);
        onSuccess(res.user);
        onClose();
      } else if (mode === 'register') {
        const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ fullName, email, password, mobileNumber, consentAccepted }),
        });
        setAuthToken(res.token);
        onSuccess(res.user);
        onClose();
      } else {
        const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/admin-login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });
        setAuthToken(res.token);
        onSuccess(res.user);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to complete request.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-0 md:p-4">
      <div className="vr-color-transition w-full max-w-md max-h-[90vh] overflow-y-auto rounded-t-2xl md:rounded-xl bg-[var(--vr-surface-elevated)] border border-[var(--vr-border)] p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center justify-between gap-4 pb-4 border-b border-[var(--vr-divider)]">
          <h2 className="text-xl font-semibold tracking-tight text-[var(--vr-text-primary)]">
            {mode === 'forgot'
              ? 'Reset Password'
              : mode === 'login'
                ? t.auth.signIn
                : mode === 'register'
                  ? t.auth.signUp
                  : t.auth.adminAccess}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sign in dialog"
            className="vr-control-transition min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-[var(--vr-text-secondary)] hover:bg-[var(--vr-surface-secondary)] hover:text-[var(--vr-text-primary)]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Mode Switcher */}
        {mode !== 'forgot' && (
          <div className="mt-4 grid grid-cols-3 gap-1 p-1 bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] rounded-lg">
            <button
              type="button"
              onClick={() => switchMode('login')}
              className={`vr-control-transition min-h-[36px] rounded-md text-xs font-semibold whitespace-nowrap ${
                mode === 'login'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => switchMode('register')}
              className={`vr-control-transition min-h-[36px] rounded-md text-xs font-semibold whitespace-nowrap ${
                mode === 'register'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              Register
            </button>
            <button
              type="button"
              onClick={() => switchMode('admin')}
              className={`vr-control-transition min-h-[36px] rounded-md text-xs font-semibold whitespace-nowrap ${
                mode === 'admin'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              Admin
            </button>
          </div>
        )}

        {mode === 'admin' && (
          <div className="mt-4 rounded-lg bg-[var(--vr-surface-secondary)] p-3.5 text-xs text-[var(--vr-text-secondary)] border border-[var(--vr-border)]">
            <div className="flex items-center gap-2 font-semibold text-[var(--vr-text-primary)]">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--vr-accessible-accent-text)]" />
              <span>Administrator Sign-In</span>
            </div>
            <p className="mt-1 leading-relaxed text-[var(--vr-text-secondary)]">
              Sign in with an administrator account provisioned on the server.
            </p>
          </div>
        )}

        {mode === 'forgot' && (
          <div className="mt-4 space-y-2">
            <button
              type="button"
              onClick={() => switchMode('login')}
              className="inline-flex min-h-[36px] items-center gap-1.5 text-xs font-semibold text-[var(--vr-accessible-accent-text)] hover:underline"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back to Sign In</span>
            </button>
            <p className="text-xs text-[var(--vr-text-secondary)] leading-relaxed">
              Enter the email address registered to your attendee or host account. We will send a single-use password reset link valid for 30 minutes.
            </p>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          {mode === 'register' && (
            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                {t.auth.fullName}
              </label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="e.g. Lineo Mokoena"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="auth-email-input"
              className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1"
            >
              {t.auth.email}
            </label>
            <input
              id="auth-email-input"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.ls"
              className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
            />
          </div>

          {mode === 'register' && (
            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                {t.auth.mobileNumber}
              </label>
              <input
                type="tel"
                value={mobileNumber}
                onChange={(e) => setMobileNumber(e.target.value)}
                placeholder="e.g. 5812 3456 or 26658123456"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>
          )}

          {mode !== 'forgot' && (
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label
                  htmlFor="auth-password-input"
                  className="block text-xs font-medium text-[var(--vr-text-secondary)]"
                >
                  {t.auth.password}
                </label>
                {mode === 'login' && (
                  <button
                    type="button"
                    data-testid="forgot-password-link"
                    onClick={() => switchMode('forgot')}
                    className="text-xs font-medium text-[var(--vr-accessible-accent-text)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] rounded px-1"
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <PasswordInput
                id="auth-password-input"
                required
                minLength={mode === 'admin' ? 12 : 6}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                controlledVisible={showPassword}
                onVisibleChange={setShowPassword}
                toggleSubject="password"
                toggleTestId="auth-password-toggle"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>
          )}

          {mode === 'register' && (
            <label className="flex items-start gap-3 pt-1 cursor-pointer">
              <input
                type="checkbox"
                checked={consentAccepted}
                onChange={(e) => setConsentAccepted(e.target.checked)}
                className="mt-0.5 h-5 w-5 rounded border-[var(--vr-input-border)] accent-[var(--vr-btn-primary-bg)]"
              />
              <span className="text-xs text-[var(--vr-text-secondary)] leading-relaxed">
                I agree to the{' '}
                <button
                  type="button"
                  onClick={() => onOpenLegal('terms')}
                  className="font-semibold text-[var(--vr-accessible-accent-text)] underline"
                >
                  Terms of Use
                </button>{' '}
                and{' '}
                <button
                  type="button"
                  onClick={() => onOpenLegal('privacy')}
                  className="font-semibold text-[var(--vr-accessible-accent-text)] underline"
                >
                  Privacy Policy
                </button>{' '}
                (Lesotho Data Protection Act 2011).
              </span>
            </label>
          )}

          {recoveryNotice && (
            <div
              role="status"
              data-testid="forgot-password-confirmation"
              className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-3.5 py-3 flex items-start gap-2.5 text-xs font-medium text-[var(--vr-text-primary)]"
            >
              <MailCheck className="h-4 w-4 shrink-0 text-[var(--vr-success-fg)] mt-0.5" />
              <span>{recoveryNotice}</span>
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-3.5 py-2.5 text-xs font-medium text-[var(--vr-error-fg)]"
            >
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="vr-control-transition w-full min-h-[44px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
          >
            {loading
              ? 'Please wait...'
              : mode === 'forgot'
                ? 'Send Reset Link'
                : mode === 'login'
                  ? t.auth.signIn
                  : mode === 'register'
                    ? t.auth.signUp
                    : 'Sign In as Admin'}
          </button>
        </form>
      </div>
    </div>
  );
};
