import React, { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, X } from 'lucide-react';
import { apiFetch, setAuthToken } from '../lib/api';
import { PasswordInput } from './PasswordInput';

interface ResetPasswordModalProps {
  token: string | null;
  onClose: () => void;
  onPasswordReset: () => void;
  onSignInAfterReset: () => void;
}

export const ResetPasswordModal: React.FC<ResetPasswordModalProps> = ({
  token,
  onClose,
  onPasswordReset,
  onSignInAfterReset,
}) => {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  useEffect(() => {
    setNewPassword('');
    setConfirmPassword('');
    setError('');
    setSuccessMessage('');
  }, [token]);

  if (!token) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Password confirmation does not match.');
      return;
    }

    setLoading(true);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({
          token,
          newPassword,
          confirmPassword,
        }),
      });
      setNewPassword('');
      setConfirmPassword('');
      setAuthToken(null);
      onPasswordReset();
      setSuccessMessage(
        res.message || 'Your password has been updated. Please sign in with your new password.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-password-title"
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-0 md:p-4"
    >
      <div className="vr-color-transition w-full max-w-md max-h-[90vh] overflow-y-auto rounded-t-2xl md:rounded-xl bg-[var(--vr-surface-elevated)] border border-[var(--vr-border)] p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center justify-between gap-4 pb-4 border-b border-[var(--vr-divider)]">
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-[var(--vr-accessible-accent-text)]" aria-hidden="true" />
            <h2
              id="reset-password-title"
              className="text-xl font-semibold tracking-tight text-[var(--vr-text-primary)]"
            >
              Set New Password
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close reset password dialog"
            className="vr-control-transition min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-[var(--vr-text-secondary)] hover:bg-[var(--vr-surface-secondary)] hover:text-[var(--vr-text-primary)]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {successMessage ? (
          <div className="mt-5 space-y-4">
            <div
              data-testid="reset-password-success"
              className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] p-4 flex items-start gap-3 text-sm text-[var(--vr-success-fg)]"
            >
              <CheckCircle2 className="h-5 w-5 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-semibold">Password Updated</p>
                <p className="text-xs leading-relaxed text-[var(--vr-text-primary)]">
                  {successMessage}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onSignInAfterReset}
              className="vr-control-transition w-full min-h-[44px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
            >
              Sign In with New Password
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            <p className="text-xs text-[var(--vr-text-secondary)] leading-relaxed">
              Choose a strong new password for your VibesRidge account. All existing sessions will be signed out once updated.
            </p>

            <div>
              <label
                htmlFor="reset-new-password"
                className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1"
              >
                New Password
              </label>
              <PasswordInput
                id="reset-new-password"
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Enter new password"
                toggleSubject="new password"
                toggleTestId="reset-new-password-toggle"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-[var(--vr-text-muted)]">
                Minimum 8 characters.
              </p>
            </div>

            <div>
              <label
                htmlFor="reset-confirm-password"
                className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1"
              >
                Confirm New Password
              </label>
              <PasswordInput
                id="reset-confirm-password"
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Confirm new password"
                toggleSubject="confirm password"
                toggleTestId="reset-confirm-password-toggle"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            {error && (
              <p
                role="alert"
                data-testid="reset-password-error"
                className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-3.5 py-2.5 text-xs font-medium text-[var(--vr-error-fg)]"
              >
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="vr-control-transition w-full min-h-[44px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-60"
            >
              {loading ? 'Updating Password...' : 'Reset Password'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
