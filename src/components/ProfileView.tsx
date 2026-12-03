import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  LogOut,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  ShieldCheck,
  Sun,
  Trash2,
  User,
} from 'lucide-react';
import { apiFetch, setAuthToken } from '../lib/api';
import { resizePosterToWebP } from '../lib/imageResize';
import { useTheme } from '../theme/ThemeProvider';
import {
  PALETTES,
  PALETTE_ROTATION_ORDER,
  type AppearanceMode,
  type ThemeSelection,
} from '../theme/palettes';
import type { UserProfile } from '../types';
import type { LegalDocType } from './LegalModal';
import { PWAInstallButton } from './PWAInstallButton';

interface ProfileViewProps {
  user: UserProfile | null;
  onUserUpdated: (user: UserProfile | null) => void;
  onRequireAuth: (mode?: 'login' | 'register' | 'admin') => void;
  onOpenHostWorkspace: () => void;
  onOpenAdminPanel: () => void;
  onOpenGateScanner: () => void;
  onOpenLegal: (doc: LegalDocType) => void;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  user,
  onUserUpdated,
  onRequireAuth,
  onOpenHostWorkspace,
  onOpenAdminPanel,
  onOpenGateScanner,
  onOpenLegal,
}) => {
  const {
    appearanceMode,
    resolvedAppearance,
    themeSelection,
    activePalette,
    setAppearanceMode,
    setThemeSelection,
    toggleLightDark,
  } = useTheme();

  const [fullName, setFullName] = useState(user?.full_name || '');
  const [mobileNumber, setMobileNumber] = useState(user?.mobile_number || '');
  const [businessName, setBusinessName] = useState(user?.business_name || '');
  const [idPhotoData, setIdPhotoData] = useState('');
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setFullName(user?.full_name || '');
    setMobileNumber(user?.mobile_number || '');
    setBusinessName(user?.business_name || '');
  }, [user?.id, user?.full_name, user?.mobile_number, user?.business_name]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage('');
    setError('');
    setSaving(true);
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/profile', {
        method: 'PATCH',
        body: JSON.stringify({ fullName, mobileNumber, businessName }),
      });
      onUserUpdated(res.user);
      setMessage('Profile updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save profile.');
    } finally {
      setSaving(false);
    }
  };

  const handleIdFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const resized = await resizePosterToWebP(file, 1080, 400 * 1024);
      setIdPhotoData(resized);
    } catch {
      setError('Could not process ID image.');
    }
  };

  const handleSubmitVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage('');
    setError('');
    setVerifying(true);
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/profile/host-verification', {
        method: 'POST',
        body: JSON.stringify({
          fullName: fullName || user?.full_name,
          mobileNumber: mobileNumber || user?.mobile_number,
          businessName,
          idDocumentData: idPhotoData,
        }),
      });
      onUserUpdated(res.user);
      setMessage('Host verification submitted. Admin reviews within 24 hours.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit verification.');
    } finally {
      setVerifying(false);
    }
  };

  const handleLogout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthToken(null);
    onUserUpdated(null);
  };

  const handleDeleteAccount = async () => {
    try {
      await apiFetch('/api/profile/delete-request', { method: 'POST' });
      setAuthToken(null);
      onUserUpdated(null);
      setConfirmDelete(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete account.');
    }
  };

  const appearanceOptions: Array<{
    key: AppearanceMode;
    label: string;
    description: string;
    Icon: React.ComponentType<{ className?: string }>;
  }> = [
    { key: 'light', label: 'Light Mode', description: 'Always use bright daylight surfaces', Icon: Sun },
    { key: 'dark', label: 'Dark Mode', description: 'Always use low-glare dark surfaces', Icon: Moon },
    { key: 'system', label: 'System Default', description: 'Follow device appearance setting', Icon: Monitor },
  ];

  return (
    <section className="space-y-6 max-w-3xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">Profile &amp; Settings</h1>
        <div className="flex flex-wrap items-center gap-2">
          <PWAInstallButton />
          <button
            type="button"
            onClick={toggleLightDark}
            className="min-h-[38px] inline-flex items-center gap-2 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-3.5 text-xs font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition whitespace-nowrap"
          >
            {resolvedAppearance === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            <span>{resolvedAppearance === 'dark' ? 'Switch to Light' : 'Switch to Dark'}</span>
          </button>
        </div>
      </div>

      {/* Quick Tools (Gate Scanner & Admin Login) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <button
          type="button"
          onClick={onOpenGateScanner}
          className="min-h-[52px] rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-4 text-left hover:border-[var(--vr-input-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-color-transition"
        >
          <p className="text-sm font-semibold text-[var(--vr-text-primary)]">Open Gate Scanner</p>
          <p className="text-xs text-[var(--vr-text-secondary)] mt-0.5">Door staff: enter event code &amp; 6-digit PIN</p>
        </button>

        {user?.role === 'admin' ? (
          <button
            type="button"
            onClick={onOpenAdminPanel}
            className="min-h-[52px] rounded-xl bg-[var(--vr-btn-primary-bg)] p-4 text-left text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition"
          >
            <p className="text-sm font-semibold">Open Admin Panel</p>
            <p className="text-xs opacity-90 mt-0.5">Approvals, payouts, refunds, fee settings</p>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onRequireAuth('admin')}
            className="min-h-[52px] rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-4 text-left hover:border-[var(--vr-input-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-color-transition"
          >
            <p className="text-sm font-semibold text-[var(--vr-text-primary)]">Admin Console Sign-In</p>
            <p className="text-xs text-[var(--vr-text-secondary)] mt-0.5">Sign in with your administrator account</p>
          </button>
        )}
      </div>

      {/* Appearance & Dynamic Colour Theme Settings */}
      <div
        data-testid="appearance-settings-card"
        className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-5 vr-color-transition"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-[var(--vr-text-primary)] flex items-center gap-2">
              <Palette className="h-4 w-4 text-[var(--vr-accessible-accent-text)] shrink-0" />
              <span>Appearance</span>
            </h2>
            <p className="text-xs text-[var(--vr-text-secondary)] mt-0.5">
              Choose your light or dark appearance and whether VibesRidge rotates palettes every 4 minutes or stays on one palette.
            </p>
          </div>
          <span className="text-xs font-medium text-[var(--vr-accessible-accent-text)]">
            Active: {PALETTES[activePalette].name} ({resolvedAppearance === 'dark' ? 'Dark' : 'Light'})
          </span>
        </div>

        {/* Category 1: Appearance Mode */}
        <div className="space-y-2">
          <p className="text-xs font-semibold text-[var(--vr-text-primary)]">Appearance Mode</p>
          <div
            role="radiogroup"
            aria-label="Appearance Mode"
            className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
          >
            {appearanceOptions.map(({ key, label, description, Icon }) => {
              const selected = appearanceMode === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`appearance-mode-${key}`}
                  onClick={() => setAppearanceMode(key)}
                  className={`flex items-start gap-2.5 rounded-lg border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition ${
                    selected
                      ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-text-primary)]'
                      : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)]'
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 mt-0.5 shrink-0 ${
                      selected ? 'text-[var(--vr-accent-surface-text)]' : 'text-[var(--vr-text-secondary)]'
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-semibold truncate">{label}</span>
                      {selected && (
                        <Check className="h-3.5 w-3.5 text-[var(--vr-accent-surface-text)] shrink-0" aria-hidden="true" />
                      )}
                    </div>
                    <p className="text-[11px] text-[var(--vr-text-secondary)] mt-0.5 leading-snug">
                      {description}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Category 2: Colour Theme */}
        <div className="space-y-2 pt-2 border-t border-[var(--vr-divider)]">
          <p className="text-xs font-semibold text-[var(--vr-text-primary)]">Colour Theme</p>
          <div
            role="radiogroup"
            aria-label="Colour Theme"
            className="grid grid-cols-1 sm:grid-cols-2 gap-2.5"
          >
            {/* Automatic Rotation option */}
            {(() => {
              const selected = themeSelection === 'auto';
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid="colour-theme-auto"
                  onClick={() => setThemeSelection('auto')}
                  className={`sm:col-span-2 flex items-center justify-between gap-3 rounded-lg border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition ${
                    selected
                      ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-text-primary)]'
                      : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)]'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <RefreshCw
                      className={`h-4 w-4 shrink-0 ${
                        selected ? 'text-[var(--vr-accent-surface-text)]' : 'text-[var(--vr-text-secondary)]'
                      }`}
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-[var(--vr-text-primary)]">
                        Automatic Rotation — changes every four minutes
                      </p>
                      <p className="text-[11px] text-[var(--vr-text-secondary)] mt-0.5">
                        Cycles across all four VibesRidge palettes while preserving your selected light or dark mode.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="inline-flex items-center gap-1" aria-hidden="true">
                      {PALETTE_ROTATION_ORDER.map((pid) => (
                        <span
                          key={pid}
                          className="h-3 w-3 rounded-full border border-[var(--vr-input-border)]"
                          style={{ backgroundColor: PALETTES[pid].swatches[1] }}
                        />
                      ))}
                    </span>
                    {selected && (
                      <Check className="h-4 w-4 text-[var(--vr-accent-surface-text)]" aria-hidden="true" />
                    )}
                  </div>
                </button>
              );
            })()}

            {/* Fixed Palette options */}
            {PALETTE_ROTATION_ORDER.map((paletteId) => {
              const def = PALETTES[paletteId];
              const selected = themeSelection === (paletteId as ThemeSelection);
              return (
                <button
                  key={paletteId}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`colour-theme-${paletteId}`}
                  onClick={() => setThemeSelection(paletteId)}
                  className={`flex items-center justify-between gap-3 rounded-lg border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition ${
                    selected
                      ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-text-primary)]'
                      : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)]'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="inline-flex items-center shrink-0" aria-hidden="true">
                      {def.swatches.map((hex, idx) => (
                        <span
                          key={hex}
                          className={`h-5 w-5 rounded-full border border-[var(--vr-surface-primary)] ${idx > 0 ? '-ml-1.5' : ''}`}
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </span>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-[var(--vr-text-primary)] truncate">
                        {def.name}
                      </p>
                      <p className="text-[11px] text-[var(--vr-text-secondary)] truncate">
                        {def.personality.split(',')[0]}
                      </p>
                    </div>
                  </div>
                  {selected && (
                    <Check className="h-4 w-4 text-[var(--vr-accent-surface-text)] shrink-0" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {!user ? (
        <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-4 vr-color-transition">
          <User className="mx-auto h-10 w-10 text-[var(--vr-text-primary)]" />
          <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">Sign in to your account</h2>
          <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
            Save your M-Pesa/EcoCash number, manage tickets, or verify as an event host in Lesotho.
          </p>
          <div className="flex flex-col sm:flex-row justify-center gap-3">
            <button
              type="button"
              onClick={() => onRequireAuth('login')}
              className="w-full sm:w-auto min-h-[42px] px-6 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition"
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => onRequireAuth('register')}
              className="w-full sm:w-auto min-h-[42px] px-6 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-sm font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition"
            >
              Create Account
            </button>
          </div>
        </div>
      ) : (
        <>
          {message && (
            <p className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-success-fg)]">
              {message}
            </p>
          )}
          {error && (
            <p className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-error-fg)]">
              {error}
            </p>
          )}

          {/* Account Details */}
          <form
            onSubmit={handleSaveProfile}
            className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4 vr-color-transition"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">{user.full_name}</h2>
                <p className="text-xs text-[var(--vr-text-secondary)] truncate">
                  {user.email} · Role: {user.role}
                </p>
              </div>
              {user.host_status === 'approved' && (
                <button
                  type="button"
                  onClick={onOpenHostWorkspace}
                  className="min-h-[38px] px-4 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)] vr-control-transition"
                >
                  My Host Events
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Full Name</label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none vr-control-transition"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                  Mobile Money Number (Payouts &amp; Checkout)
                </label>
                <input
                  type="tel"
                  value={mobileNumber}
                  onChange={(e) => setMobileNumber(e.target.value)}
                  placeholder="26658123456"
                  className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] font-mono-tabular focus:border-[var(--vr-focus-ring)] focus:outline-none vr-control-transition"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="submit"
                disabled={saving}
                className="w-full sm:w-auto min-h-[42px] px-5 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-60 vr-control-transition"
              >
                {saving ? 'Saving...' : 'Save Profile'}
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className="w-full sm:w-auto min-h-[42px] inline-flex items-center justify-center gap-2 px-5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-sm font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] vr-control-transition"
              >
                <LogOut className="h-4 w-4" />
                Sign Out
              </button>
            </div>
          </form>

          {/* Host Verification Form */}
          <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4 vr-color-transition">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-[var(--vr-text-primary)]" />
                <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">Host Verification</h2>
              </div>
              <span
                className={`text-xs font-semibold capitalize ${
                  user.host_status === 'approved'
                    ? 'text-[var(--vr-success-fg)]'
                    : user.host_status === 'rejected'
                      ? 'text-[var(--vr-error-fg)]'
                      : 'text-[var(--vr-text-secondary)]'
                }`}
              >
                Status: {user.host_status}
              </span>
            </div>

            {user.host_status === 'approved' ? (
              <div className="flex items-center gap-2 text-sm text-[var(--vr-success-fg)]">
                <CheckCircle2 className="h-5 w-5 shrink-0" />
                <span>Verified host. Payouts go to {user.mobile_number || 'your mobile money number'}.</span>
              </div>
            ) : user.host_status === 'pending' ? (
              <p className="text-sm text-[var(--vr-text-secondary)]">
                Your National ID / Passport verification is queued for admin review (target: within 24 hours).
              </p>
            ) : (
              <form onSubmit={handleSubmitVerification} className="space-y-4">
                <p className="text-xs text-[var(--vr-text-secondary)]">
                  Hosts must verify once before creating an event. Your ID photo is stored privately and visible only to admin.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      Business / Organiser Name (optional)
                    </label>
                    <input
                      type="text"
                      value={businessName}
                      onChange={(e) => setBusinessName(e.target.value)}
                      placeholder="e.g. Maluti Live Events"
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none vr-control-transition"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      National ID or Passport Photo
                    </label>
                    <input
                      type="file"
                      accept="image/*"
                      required
                      onChange={handleIdFile}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 py-2 text-xs text-[var(--vr-text-primary)]"
                    />
                  </div>
                </div>

                {idPhotoData && (
                  <img src={idPhotoData} alt="ID preview" className="h-28 rounded-lg border border-[var(--vr-border)] object-contain" />
                )}

                <button
                  type="submit"
                  disabled={verifying}
                  className="w-full sm:w-auto min-h-[42px] px-5 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-60 vr-control-transition"
                >
                  {verifying ? 'Submitting...' : 'Submit Host Verification'}
                </button>
              </form>
            )}
          </div>

          {/* Delete Account */}
          <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-3 vr-color-transition">
            <h2 className="text-sm font-semibold text-[var(--vr-text-primary)]">Data &amp; Account Deletion</h2>
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="min-h-[40px] inline-flex items-center gap-2 text-xs font-semibold text-[var(--vr-error-fg)] hover:underline"
              >
                <Trash2 className="h-4 w-4" />
                Request Account Deletion
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs text-[var(--vr-error-fg)]">This permanently anonymizes your profile. Continue?</span>
                <button
                  type="button"
                  onClick={handleDeleteAccount}
                  className="min-h-[38px] px-4 rounded-lg bg-[var(--vr-error-solid-bg)] hover:opacity-90 text-xs font-semibold text-[var(--vr-error-solid-fg)]"
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="min-h-[38px] px-4 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)]"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {/* Legal Footer Links */}
      <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--vr-text-muted)] pt-2">
        <button type="button" onClick={() => onOpenLegal('terms')} className="hover:text-[var(--vr-text-primary)] hover:underline min-h-[36px]">
          Terms of Use
        </button>
        <button type="button" onClick={() => onOpenLegal('privacy')} className="hover:text-[var(--vr-text-primary)] hover:underline min-h-[36px]">
          Privacy Policy
        </button>
        <button type="button" onClick={() => onOpenLegal('host_agreement')} className="hover:text-[var(--vr-text-primary)] hover:underline min-h-[36px]">
          Host Agreement
        </button>
        <button type="button" onClick={() => onOpenLegal('refund')} className="hover:text-[var(--vr-text-primary)] hover:underline min-h-[36px]">
          Refund Policy
        </button>
      </div>
    </section>
  );
};
