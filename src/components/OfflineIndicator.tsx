import React from 'react';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div className="fixed bottom-16 sm:bottom-20 md:bottom-5 left-3 right-3 sm:left-4 sm:right-auto z-50 flex items-center gap-2 rounded-lg bg-[var(--vr-warning-bg)] border border-[var(--vr-warning-border)] px-3.5 py-2 text-xs font-semibold text-[var(--vr-warning-fg)] shadow-lg">
      <WifiOff className="h-4 w-4 shrink-0" />
      <span>Offline mode — Cached tickets &amp; gate list available</span>
    </div>
  );
};
