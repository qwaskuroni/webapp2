import React from 'react';
import {MoreVertical, PlusSquare, Share, Smartphone, X} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import type {BrowserPlatform} from '../hooks/usePWAInstall';

interface InstallPromptPopupProps {
  isOpen: boolean;
  showInstructions: boolean;
  platform: BrowserPlatform;
  appIconUrl?: string;
  appName?: string;
  isApkAvailable?: boolean;
  onDownloadApk?: () => void;
  onDismiss: () => void;
  onAddToHome: () => void;
}

export const InstallPromptPopup: React.FC<InstallPromptPopupProps> = ({
  isOpen,
  showInstructions,
  platform,
  appIconUrl,
  appName,
  isApkAvailable = false,
  onDownloadApk,
  onDismiss,
  onAddToHome,
}) => {
  const isIOS = platform === 'ios-safari' || platform === 'ios-other';
  const isAndroid = platform === 'android-chrome';

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.aside
          initial={{opacity: 0, y: 16, scale: 0.98}}
          animate={{opacity: 1, y: 0, scale: 1}}
          exit={{opacity: 0, y: 12, scale: 0.98}}
          transition={{duration: 0.2, ease: [0.16, 1, 0.3, 1]}}
          role="dialog"
          aria-modal="false"
          aria-labelledby="pwa-install-title"
          className="fixed left-3 right-3 sm:left-auto sm:right-6 bottom-[calc(8.75rem+env(safe-area-inset-bottom))] z-30 sm:w-[360px] pointer-events-auto"
        >
          <div className="rounded-2xl bg-[#161A23]/98 backdrop-blur-xl border border-white/[0.1] shadow-2xl shadow-black/60 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                {appIconUrl ? (
                  <img
                    src={appIconUrl}
                    alt={appName || 'App icon'}
                    className="w-11 h-11 rounded-xl border border-white/[0.12] object-cover shrink-0 bg-[#0B0D11]"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
                    <Smartphone className="w-5 h-5 stroke-[1.8]" />
                  </div>
                )}
                <div className="min-w-0">
                  <h2
                    id="pwa-install-title"
                    className="text-[15px] font-semibold text-[#F3F5F8] leading-snug truncate"
                  >
                    Install {appName?.trim() || 'App'}
                  </h2>
                  {!showInstructions && (
                    <p className="mt-1 text-[13px] text-[#9CA3AF] leading-relaxed">
                      Add{' '}
                      <span className="text-[#E5E7EB] font-medium">
                        {appName?.trim() || 'this app'}
                      </span>{' '}
                      to your phone home screen to open it like a native app.
                    </p>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={onDismiss}
                aria-label="Close"
                className="min-h-[36px] min-w-[36px] -mr-1.5 -mt-1.5 flex items-center justify-center rounded-lg text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {showInstructions ? (
              <div className="mt-3 pt-3 border-t border-white/[0.08] space-y-2.5 text-[13px] text-[#D1D5DB] leading-relaxed">
                {isIOS ? (
                  <>
                    <p className="text-xs font-medium text-[#9CA3AF]">
                      On iPhone / iPad Safari:
                    </p>
                    <ol className="space-y-2">
                      <li className="flex items-center gap-2">
                        <span className="w-5 h-5 rounded-full bg-white/[0.08] text-xs font-medium flex items-center justify-center shrink-0">
                          1
                        </span>
                        <span className="flex items-center gap-1.5 flex-wrap">
                          Tap the <Share className="w-3.5 h-3.5 text-emerald-400 inline" />{' '}
                          <strong className="text-[#F3F5F8]">Share</strong> button in Safari.
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <span className="w-5 h-5 rounded-full bg-white/[0.08] text-xs font-medium flex items-center justify-center shrink-0">
                          2
                        </span>
                        <span className="flex items-center gap-1.5 flex-wrap">
                          Scroll and tap{' '}
                          <PlusSquare className="w-3.5 h-3.5 text-emerald-400 inline" />{' '}
                          <strong className="text-[#F3F5F8]">Add to Home Screen</strong>.
                        </span>
                      </li>
                    </ol>
                  </>
                ) : isAndroid ? (
                  <>
                    <p className="text-xs font-medium text-[#9CA3AF]">
                      On Android Chrome:
                    </p>
                    <ol className="space-y-2">
                      <li className="flex items-center gap-2">
                        <span className="w-5 h-5 rounded-full bg-white/[0.08] text-xs font-medium flex items-center justify-center shrink-0">
                          1
                        </span>
                        <span className="flex items-center gap-1.5 flex-wrap">
                          Tap the <MoreVertical className="w-3.5 h-3.5 text-emerald-400 inline" />{' '}
                          <strong className="text-[#F3F5F8]">Menu</strong> icon in the top-right.
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <span className="w-5 h-5 rounded-full bg-white/[0.08] text-xs font-medium flex items-center justify-center shrink-0">
                          2
                        </span>
                        <span>
                          Tap <strong className="text-[#F3F5F8]">Add to home screen</strong> or{' '}
                          <strong className="text-[#F3F5F8]">Install app</strong>.
                        </span>
                      </li>
                    </ol>
                  </>
                ) : (
                  <p>
                    Open your browser menu and select{' '}
                    <strong className="text-[#F3F5F8]">Install app</strong> or{' '}
                    <strong className="text-[#F3F5F8]">Add to Home Screen</strong>.
                  </p>
                )}

                <div className="pt-1 flex justify-end">
                  <button
                    type="button"
                    onClick={onDismiss}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-white/[0.08] hover:bg-white/[0.12] text-[13px] font-medium text-[#F3F5F8] transition-colors whitespace-nowrap shrink-0"
                  >
                    Got it
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-4 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onDismiss}
                  className="min-h-[44px] px-4 py-2 rounded-xl text-[13px] font-medium text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0"
                >
                  Later
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (isApkAvailable && onDownloadApk) {
                      onDismiss();
                      onDownloadApk();
                    } else {
                      onAddToHome();
                    }
                  }}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-[13px] font-semibold text-white transition-all whitespace-nowrap shrink-0"
                >
                  {isApkAvailable && onDownloadApk
                    ? 'Download App (.apk)'
                    : 'Add to Home'}
                </button>
              </div>
            )}
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
};
