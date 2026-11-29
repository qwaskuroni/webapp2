import React from 'react';
import {WifiOff} from 'lucide-react';

interface OfflineBannerProps {
  isOnline: boolean;
}

export const OfflineBanner: React.FC<OfflineBannerProps> = ({isOnline}) => {
  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="shrink-0 bg-amber-500/12 border-b border-amber-500/25 px-4 py-2 flex items-center justify-center gap-2 text-xs text-amber-200"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0 text-amber-400" />
      <span>Offline mode — messages are saved locally on this device.</span>
    </div>
  );
};
