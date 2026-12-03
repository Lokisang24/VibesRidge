import React, { useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import {
  Camera,
  CheckCircle2,
  CloudOff,
  Download,
  RefreshCw,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { t } from '../i18n/en';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { PasswordInput } from './PasswordInput';

interface GateScannerProps {
  initialEventCode?: string;
}

interface OfflineTicketRecord {
  id: string;
  token_hash: string;
  holder_name: string;
  reference_code: string;
  ticket_type_name: string;
  status: 'valid' | 'checked_in';
  checked_in_at: string | null;
}

interface OfflineQueuedScan {
  referenceCode: string;
  action: 'checkin' | 'reentry';
  gateLabel: string;
  at: string;
}

type ScanScreenState =
  | null
  | {
      type: 'valid';
      holderName: string;
      ticketType: string;
      referenceCode: string;
    }
  | {
      type: 'already_checked_in';
      ticketId: string;
      holderName: string;
      ticketType: string;
      referenceCode: string;
      checkedInAt: string;
      reentryAllowed: boolean;
    }
  | {
      type: 'invalid';
      reason: string;
    };

async function sha256Browser(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export const GateScanner: React.FC<GateScannerProps> = ({ initialEventCode = '' }) => {
  const isOnline = useOnlineStatus();
  const [eventCode, setEventCode] = useState(initialEventCode);
  const [pin, setPin] = useState('');
  const [gateLabel, setGateLabel] = useState('Main Gate');
  const [gateToken, setGateToken] = useState<string | null>(null);
  const [gateEvent, setGateEvent] = useState<{
    id: string;
    event_code: string;
    title: string;
    venue_name: string;
    reentry_allowed: boolean;
  } | null>(null);

  const [stats, setStats] = useState({ checkedIn: 0, total: 0 });
  const [offlineBundle, setOfflineBundle] = useState<OfflineTicketRecord[]>([]);
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueuedScan[]>([]);
  const [offlineSim, setOfflineSim] = useState(false);

  const [manualRef, setManualRef] = useState('');
  const [manualName, setManualName] = useState('');
  const [qrInput, setQrInput] = useState('');
  const [cameraActive, setCameraActive] = useState(false);
  const [resultScreen, setResultScreen] = useState<ScanScreenState>(null);
  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const effectiveOffline = !isOnline || offlineSim;

  useEffect(() => {
    if (initialEventCode) setEventCode(initialEventCode);
  }, [initialEventCode]);

  // Load any saved offline bundle for this eventCode
  useEffect(() => {
    const code = eventCode.trim().toUpperCase();
    if (!code) return;
    try {
      const bundleRaw =
        localStorage.getItem(`vibesridge_gate_bundle_${code}`) ??
        localStorage.getItem(`eventlink_gate_bundle_${code}`);
      if (bundleRaw) setOfflineBundle(JSON.parse(bundleRaw) as OfflineTicketRecord[]);
      const queueRaw =
        localStorage.getItem(`vibesridge_gate_queue_${code}`) ??
        localStorage.getItem(`eventlink_gate_queue_${code}`);
      if (queueRaw) setOfflineQueue(JSON.parse(queueRaw) as OfflineQueuedScan[]);
    } catch {
      // ignore
    }
  }, [eventCode]);

  const stopCamera = async () => {
    if (scannerRef.current) {
      try {
        await scannerRef.current.stop();
        scannerRef.current.clear();
      } catch {
        // ignore
      }
      scannerRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, []);

  const refreshStats = async (code: string, token: string) => {
    if (effectiveOffline) return;
    try {
      const res = await apiFetch<{ checkedIn: number; total: number }>(`/api/gate/${code}/stats`, {
        gateToken: token,
      });
      setStats(res);
    } catch {
      // ignore
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const code = eventCode.trim().toUpperCase();
    try {
      const res = await apiFetch<{
        gateToken: string;
        event: { id: string; event_code: string; title: string; venue_name: string; reentry_allowed: boolean };
      }>(`/api/gate/${code}/verify-pin`, {
        method: 'POST',
        body: JSON.stringify({ pin: pin.trim() }),
      });
      setGateToken(res.gateToken);
      setGateEvent(res.event);
      setEventCode(res.event.event_code);
      await refreshStats(res.event.event_code, res.gateToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to unlock gate.');
    }
  };

  const handleDownloadOffline = async () => {
    if (!gateToken || !gateEvent) return;
    setError('');
    try {
      const res = await apiFetch<{ downloadedAt: string; tickets: OfflineTicketRecord[] }>(
        `/api/gate/${gateEvent.event_code}/offline-bundle`,
        { gateToken }
      );
      setOfflineBundle(res.tickets);
      localStorage.setItem(`vibesridge_gate_bundle_${gateEvent.event_code}`, JSON.stringify(res.tickets));
      setStats({
        checkedIn: res.tickets.filter((tk) => tk.status === 'checked_in').length,
        total: res.tickets.length,
      });
      setStatusNote(`Downloaded ${res.tickets.length} ticket hashes for offline scanning.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download offline ticket list.');
    }
  };

  const handleSyncOffline = async () => {
    if (!gateToken || !gateEvent || offlineQueue.length === 0) return;
    setError('');
    try {
      const res = await apiFetch<{ synced: number; duplicates: number }>(
        `/api/gate/${gateEvent.event_code}/sync-offline`,
        {
          method: 'POST',
          gateToken,
          body: JSON.stringify({ scans: offlineQueue }),
        }
      );
      setOfflineQueue([]);
      localStorage.removeItem(`vibesridge_gate_queue_${gateEvent.event_code}`);
      localStorage.removeItem(`eventlink_gate_queue_${gateEvent.event_code}`);
      setStatusNote(
        `Synced ${res.synced} offline check-in(s).${res.duplicates > 0 ? ` Flagged ${res.duplicates} duplicate(s) for host.` : ''}`
      );
      await refreshStats(gateEvent.event_code, gateToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    }
  };

  const performOfflineLookup = async (params: { qrToken?: string; referenceCode?: string; holderName?: string }) => {
    if (!gateEvent) return;
    if (offlineBundle.length === 0) {
      setResultScreen({ type: 'invalid', reason: 'No offline ticket list downloaded on this device.' });
      return;
    }

    let match: OfflineTicketRecord | undefined;
    if (params.qrToken) {
      const tokenPart = params.qrToken.includes('/t/') ? params.qrToken.split('/t/').pop()!.split('?')[0] : params.qrToken;
      const hash = await sha256Browser(tokenPart.trim());
      match = offlineBundle.find((tk) => tk.token_hash === hash);
    } else if (params.referenceCode && params.holderName) {
      const refUpper = params.referenceCode.trim().toUpperCase();
      match = offlineBundle.find((tk) => tk.reference_code.toUpperCase() === refUpper);
      if (match && match.holder_name.trim().toLowerCase() !== params.holderName.trim().toLowerCase()) {
        setResultScreen({ type: 'invalid', reason: 'Holder name does not match' });
        return;
      }
    }

    if (!match) {
      setResultScreen({ type: 'invalid', reason: 'Ticket not found in offline list' });
      return;
    }

    const nowIso = new Date().toISOString();
    if (match.status === 'checked_in') {
      if (gateEvent.reentry_allowed) {
        setResultScreen({
          type: 'already_checked_in',
          ticketId: match.id,
          holderName: match.holder_name,
          ticketType: match.ticket_type_name,
          referenceCode: match.reference_code,
          checkedInAt: match.checked_in_at || nowIso,
          reentryAllowed: true,
        });
      } else {
        setResultScreen({ type: 'invalid', reason: 'Already checked in (re-entry off)' });
      }
      return;
    }

    const updatedBundle = offlineBundle.map((tk) =>
      tk.id === match!.id ? { ...tk, status: 'checked_in' as const, checked_in_at: nowIso } : tk
    );
    setOfflineBundle(updatedBundle);
    localStorage.setItem(`vibesridge_gate_bundle_${gateEvent.event_code}`, JSON.stringify(updatedBundle));

    const nextQueue: OfflineQueuedScan[] = [
      ...offlineQueue,
      { referenceCode: match.reference_code, action: 'checkin', gateLabel, at: nowIso },
    ];
    setOfflineQueue(nextQueue);
    localStorage.setItem(`vibesridge_gate_queue_${gateEvent.event_code}`, JSON.stringify(nextQueue));

    setStats({
      checkedIn: updatedBundle.filter((tk) => tk.status === 'checked_in').length,
      total: updatedBundle.length,
    });

    setResultScreen({
      type: 'valid',
      holderName: match.holder_name,
      ticketType: match.ticket_type_name,
      referenceCode: match.reference_code,
    });
  };

  const submitScan = async (params: { qrToken?: string; referenceCode?: string; holderName?: string }) => {
    if (!gateEvent || !gateToken) return;
    setError('');
    if (effectiveOffline) {
      await performOfflineLookup(params);
      return;
    }

    try {
      const res = await apiFetch<{
        result: 'valid' | 'already_checked_in' | 'invalid';
        ticketId?: string;
        holderName?: string;
        ticketType?: string;
        referenceCode?: string;
        checkedInAt?: string;
        reentryAllowed?: boolean;
        reason?: string;
      }>(`/api/gate/${gateEvent.event_code}/scan`, {
        method: 'POST',
        gateToken,
        body: JSON.stringify({ ...params, gateLabel }),
      });

      if (res.result === 'valid') {
        setResultScreen({
          type: 'valid',
          holderName: res.holderName || '',
          ticketType: res.ticketType || '',
          referenceCode: res.referenceCode || '',
        });
        await refreshStats(gateEvent.event_code, gateToken);
      } else if (res.result === 'already_checked_in') {
        setResultScreen({
          type: 'already_checked_in',
          ticketId: res.ticketId || '',
          holderName: res.holderName || '',
          ticketType: res.ticketType || '',
          referenceCode: res.referenceCode || '',
          checkedInAt: res.checkedInAt || new Date().toISOString(),
          reentryAllowed: Boolean(res.reentryAllowed),
        });
      } else {
        setResultScreen({ type: 'invalid', reason: res.reason || 'Invalid ticket' });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Scan failed.');
    }
  };

  const handleAllowReentry = async () => {
    if (!gateEvent || !gateToken || resultScreen?.type !== 'already_checked_in') return;
    if (effectiveOffline) {
      const nextQueue: OfflineQueuedScan[] = [
        ...offlineQueue,
        {
          referenceCode: resultScreen.referenceCode,
          action: 'reentry',
          gateLabel,
          at: new Date().toISOString(),
        },
      ];
      setOfflineQueue(nextQueue);
      localStorage.setItem(`vibesridge_gate_queue_${gateEvent.event_code}`, JSON.stringify(nextQueue));
      setResultScreen({
        type: 'valid',
        holderName: `${resultScreen.holderName} (Re-entry)`,
        ticketType: resultScreen.ticketType,
        referenceCode: resultScreen.referenceCode,
      });
      return;
    }

    await apiFetch(`/api/gate/${gateEvent.event_code}/reentry`, {
      method: 'POST',
      gateToken,
      body: JSON.stringify({ ticketId: resultScreen.ticketId, gateLabel }),
    });
    setResultScreen({
      type: 'valid',
      holderName: `${resultScreen.holderName} (Re-entry)`,
      ticketType: resultScreen.ticketType,
      referenceCode: resultScreen.referenceCode,
    });
  };

  const startCamera = async () => {
    setError('');
    setCameraActive(true);
    try {
      const html5Qr = new Html5Qrcode('gate-qr-reader');
      scannerRef.current = html5Qr;
      await html5Qr.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          void stopCamera();
          void submitScan({ qrToken: decodedText });
        },
        () => {}
      );
    } catch {
      setCameraActive(false);
      setError('Camera unavailable or permission denied. Use Manual Lookup or paste a QR URL below.');
    }
  };

  return (
    <section className="space-y-6 max-w-2xl mx-auto">
      {!gateToken || !gateEvent ? (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-5">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">{t.gate.title}</h1>
            <p className="text-xs text-[var(--vr-text-secondary)] mt-1">
              Door staff need no account. Enter the event code and 6-digit PIN provided by the host.
            </p>
          </div>

          <form onSubmit={handleUnlock} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                {t.gate.enterCode}
              </label>
              <input
                type="text"
                required
                value={eventCode}
                onChange={(e) => setEventCode(e.target.value.toUpperCase())}
                placeholder="Event code"
                className="vr-control-transition w-full min-h-[44px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-4 text-base font-mono-tabular uppercase text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="gate-pin-input"
                className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1"
              >
                {t.gate.enterPin}
              </label>
              <PasswordInput
                id="gate-pin-input"
                inputMode="numeric"
                maxLength={6}
                required
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="6-digit PIN"
                toggleSubject="Gate PIN"
                toggleTestId="gate-pin-toggle"
                className="vr-control-transition w-full min-h-[44px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-4 text-base font-mono-tabular tracking-widest text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                Entrance / Gate Label
              </label>
              <input
                type="text"
                value={gateLabel}
                onChange={(e) => setGateLabel(e.target.value)}
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-4 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            {error && (
              <p className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-3.5 py-2.5 text-xs font-semibold text-[var(--vr-error-fg)]">
                {error}
              </p>
            )}

            <button
              type="submit"
              className="vr-control-transition w-full min-h-[44px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
            >
              {t.gate.unlock}
            </button>
          </form>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Gate Header & Counter */}
          <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[var(--vr-accessible-accent-text)]">
                {gateEvent.event_code} · {gateLabel}
              </p>
              <h1 className="text-lg font-bold text-[var(--vr-text-primary)] truncate">{gateEvent.title}</h1>
            </div>
            <div className="text-left sm:text-right">
              <p className="text-xs text-[var(--vr-text-muted)]">Checked in</p>
              <p className="font-mono-tabular text-2xl font-bold text-[var(--vr-text-primary)]">
                {stats.checkedIn} / {stats.total}
              </p>
            </div>
          </div>

          {/* Offline Bundle & Sync Bar */}
          <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleDownloadOffline}
                disabled={effectiveOffline}
                className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-input-border)] px-4 text-xs font-semibold text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] disabled:opacity-50 whitespace-nowrap"
              >
                <Download className="h-4 w-4" />
                <span>{t.gate.downloadOffline} ({offlineBundle.length})</span>
              </button>

              {offlineQueue.length > 0 && (
                <button
                  type="button"
                  onClick={handleSyncOffline}
                  disabled={effectiveOffline}
                  className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-4 text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className="h-4 w-4" />
                  <span>{t.gate.syncOffline} ({offlineQueue.length})</span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setOfflineSim(!offlineSim)}
              className={`vr-control-transition min-h-[38px] inline-flex items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold whitespace-nowrap ${
                effectiveOffline
                  ? 'border-[var(--vr-warning-border)] bg-[var(--vr-warning-bg)] text-[var(--vr-warning-fg)]'
                  : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]'
              }`}
            >
              <CloudOff className="h-3.5 w-3.5" />
              <span>{effectiveOffline ? 'Offline Active' : 'Test Offline Mode'}</span>
            </button>
          </div>

          {statusNote && (
            <p className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-4 py-2.5 text-xs font-semibold text-[var(--vr-success-fg)]">
              {statusNote}
            </p>
          )}
          {error && (
            <p className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-4 py-2.5 text-xs font-semibold text-[var(--vr-error-fg)]">
              {error}
            </p>
          )}

          {/* Camera QR Scanner */}
          <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">{t.gate.scanCamera}</h2>
              {!cameraActive ? (
                <button
                  type="button"
                  onClick={startCamera}
                  className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-4 text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
                >
                  <Camera className="h-4 w-4" />
                  <span>Start Camera</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopCamera}
                  className="vr-control-transition min-h-[40px] px-4 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] whitespace-nowrap"
                >
                  Stop Camera
                </button>
              )}
            </div>

            <div id="gate-qr-reader" className={cameraActive ? 'rounded-lg overflow-hidden' : 'hidden'} />

            {/* QR Token Paste / Quick Verify */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (qrInput.trim()) void submitScan({ qrToken: qrInput.trim() });
              }}
              className="flex flex-col sm:flex-row gap-2"
            >
              <input
                type="text"
                value={qrInput}
                onChange={(e) => setQrInput(e.target.value)}
                placeholder="Or paste scanned QR URL / token..."
                className="vr-control-transition flex-1 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm font-mono-tabular text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
              <button
                type="submit"
                className="vr-control-transition min-h-[42px] px-4 rounded-lg bg-[var(--vr-btn-primary-bg)] text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
              >
                Verify QR
              </button>
            </form>
          </div>

          {/* Manual Fallback (Reference Code AND Holder Name) */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitScan({ referenceCode: manualRef, holderName: manualName });
            }}
            className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-3"
          >
            <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">{t.gate.manualLookup}</h2>
            <p className="text-xs text-[var(--vr-text-secondary)]">
              Both the ticket reference code and the ticket holder’s full name must match.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input
                type="text"
                required
                value={manualRef}
                onChange={(e) => setManualRef(e.target.value.toUpperCase())}
                placeholder="Reference (VR-XXXX-XXXX)"
                className="vr-control-transition min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm font-mono-tabular uppercase text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
              <input
                type="text"
                required
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
                placeholder="Holder full name"
                className="vr-control-transition min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>
            <button
              type="submit"
              className="vr-control-transition w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
            >
              <Search className="h-4 w-4" />
              <span>Check In Ticket</span>
            </button>
          </form>
        </div>
      )}

      {/* Full-Display Permanent Functional Green / Monochrome Re-entry / Red Gate Result Screen */}
      {resultScreen && (
        <div
          data-vr-static-colors="true"
          className={`fixed inset-0 z-50 flex flex-col items-center justify-center p-6 text-center ${
            resultScreen.type === 'valid'
              ? 'bg-[var(--vr-success-solid-bg)] text-[var(--vr-success-solid-fg)]'
              : resultScreen.type === 'already_checked_in'
                ? 'bg-[#141414] text-white border-4 border-[#404040]'
                : 'bg-[var(--vr-error-solid-bg)] text-[var(--vr-error-solid-fg)]'
          }`}
        >
          <div className="max-w-md w-full space-y-5">
            {resultScreen.type === 'valid' && (
              <>
                <CheckCircle2 className="mx-auto h-24 w-24" />
                <h2 className="text-4xl font-bold">VALID ENTRY</h2>
                <p className="text-2xl font-semibold">{resultScreen.holderName}</p>
                <p className="text-lg opacity-95">
                  {resultScreen.ticketType} · <span className="font-mono-tabular">{resultScreen.referenceCode}</span>
                </p>
              </>
            )}

            {resultScreen.type === 'already_checked_in' && (
              <>
                <ShieldAlert className="mx-auto h-24 w-24" />
                <h2 className="text-3xl font-bold">
                  Already checked in at{' '}
                  {new Date(resultScreen.checkedInAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })}
                </h2>
                <p className="text-xl font-semibold">{resultScreen.holderName}</p>
                <p className="text-base text-[#D4D4D8]">
                  {resultScreen.ticketType} · Verify wristband or hand stamp before allowing re-entry.
                </p>
                {resultScreen.reentryAllowed && (
                  <button
                    type="button"
                    onClick={handleAllowReentry}
                    className="w-full min-h-[52px] rounded-xl bg-white text-[#141414] text-base font-bold hover:bg-[#F4F4F5]"
                  >
                    {t.gate.allowReentry}
                  </button>
                )}
              </>
            )}

            {resultScreen.type === 'invalid' && (
              <>
                <XCircle className="mx-auto h-24 w-24" />
                <h2 className="text-4xl font-bold">INVALID TICKET</h2>
                <p className="text-xl font-medium opacity-95">{resultScreen.reason}</p>
              </>
            )}

            <button
              type="button"
              onClick={() => {
                setResultScreen(null);
                setQrInput('');
              }}
              className="w-full min-h-[52px] rounded-xl text-base font-semibold border bg-white/15 hover:bg-white/25 text-white border-white/30"
            >
              Scan Next Ticket
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
