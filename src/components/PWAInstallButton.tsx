import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Download, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  tone?: 'default' | 'on-dark';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ tone = 'default' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const [copied, setCopied] = useState(false);

  if (isInstalled) return null;

  const handleClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setShowGuide(true);
  };

  const handleCopyUrl = async () => {
    const url = window.location.origin;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      const input = document.createElement('input');
      input.value = url;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const modal = showGuide && typeof document !== 'undefined'
    ? createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-install-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowGuide(false);
          }}
          className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-sm p-0 sm:p-4"
        >
          <div className="vr-color-transition w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-t-2xl sm:rounded-xl bg-[var(--vr-surface-elevated)] p-5 sm:p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] border border-[var(--vr-border)] space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--vr-nav-cta-bg)] text-[var(--vr-nav-cta-fg)]">
                  <Smartphone className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <h3 id="pwa-install-title" className="text-base font-semibold text-[var(--vr-text-primary)]">
                    Install VibesRidge
                  </h3>
                  <p className="text-xs text-[var(--vr-text-secondary)]">
                    Discover. Explore. Experience. · Offline tickets &amp; gate scanner
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close install instructions"
                className="vr-control-transition min-h-[40px] min-w-[40px] shrink-0 flex items-center justify-center rounded-lg text-[var(--vr-text-secondary)] hover:bg-[var(--vr-surface-secondary)] hover:text-[var(--vr-text-primary)]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {isIOS ? (
              <div className="rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] p-4 text-sm text-[var(--vr-text-primary)] space-y-2 leading-relaxed">
                <p>1. Open this link in <strong>Safari</strong> on your iPhone or iPad.</p>
                <p>2. Tap the <strong>Share</strong> icon in the toolbar.</p>
                <p>3. Scroll down and tap <strong>Add to Home Screen</strong>.</p>
              </div>
            ) : (
              <div className="rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] p-4 text-sm text-[var(--vr-text-primary)] space-y-2 leading-relaxed">
                <p>
                  1. Open this app directly in <strong>Chrome on Android</strong> (if viewing inside an embedded frame, copy the URL below and open it in a Chrome tab).
                </p>
                <p>
                  2. Tap <strong>Install App</strong> or open Chrome&apos;s <strong>⋮ menu → Install app / Add to Home screen</strong>.
                </p>
              </div>
            )}

            <div className="rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] px-3 py-2 text-xs font-mono-tabular text-[var(--vr-text-secondary)] truncate">
              {typeof window !== 'undefined' ? window.location.origin : ''}
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                onClick={handleCopyUrl}
                className="vr-control-transition flex-1 min-h-[42px] inline-flex items-center justify-center gap-2 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)]"
              >
                {copied ? <Check className="h-4 w-4 text-[var(--vr-success-fg)]" /> : <Copy className="h-4 w-4" />}
                <span>{copied ? 'Link Copied' : 'Copy App URL'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="vr-control-transition flex-1 min-h-[42px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
              >
                Done
              </button>
            </div>
          </div>
        </div>,
        document.body
      )
    : null;

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className={
          tone === 'on-dark'
            ? 'vr-control-transition inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 py-1.5 text-xs font-medium text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] whitespace-nowrap shrink-0'
            : 'vr-control-transition inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap shrink-0'
        }
      >
        <Download className="h-3.5 w-3.5" />
        <span>Install App</span>
      </button>

      {modal}
    </>
  );
};
