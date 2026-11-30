import React from 'react';
import {BellRing, X} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import type {LiveNotificationToast} from '../hooks/useLiveNotifications';

interface LiveNotificationBannerProps {
  toast: LiveNotificationToast | null;
  showPermissionDialog: boolean;
  siteImageUrl: string;
  siteName: string;
  onDismissToast: () => void;
  onClickToast: () => void;
  onAllowNotifications: () => void;
  onDismissPermissionDialog: () => void;
}

export const LiveNotificationBanner: React.FC<LiveNotificationBannerProps> = ({
  toast,
  showPermissionDialog,
  siteImageUrl,
  siteName,
  onDismissToast,
  onClickToast,
  onAllowNotifications,
  onDismissPermissionDialog,
}) => {
  return (
    <>
      {/* Gesture-backed notification permission popup on site entry */}
      <AnimatePresence>
        {showPermissionDialog && (
          <motion.aside
            initial={{opacity: 0, y: 16, scale: 0.98}}
            animate={{opacity: 1, y: 0, scale: 1}}
            exit={{opacity: 0, y: 12, scale: 0.98}}
            transition={{duration: 0.2, ease: [0.16, 1, 0.3, 1]}}
            role="dialog"
            aria-modal="false"
            aria-labelledby="live-notif-permission-title"
            className="fixed left-3 right-3 sm:left-auto sm:right-6 bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-30 sm:w-[360px] pointer-events-auto"
          >
            <div className="rounded-2xl bg-[#161A23]/98 backdrop-blur-xl border border-white/[0.1] shadow-2xl shadow-black/60 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <div className="relative w-11 h-11 rounded-full bg-[#0B0D11] border border-white/[0.12] overflow-hidden shrink-0">
                    <img
                      src={siteImageUrl}
                      alt={siteName}
                      className="w-full h-full object-cover"
                    />
                    <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-emerald-600 border border-[#161A23] flex items-center justify-center">
                      <BellRing className="w-2.5 h-2.5 text-white" />
                    </span>
                  </div>
                  <div className="min-w-0">
                    <h2
                      id="live-notif-permission-title"
                      className="text-[15px] font-semibold text-[#F3F5F8] leading-snug truncate"
                    >
                      {siteName}
                    </h2>
                    <p className="mt-1 text-[13px] text-[#9CA3AF] leading-relaxed">
                      Allow live notifications to get new message replies with
                      sound.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  data-notif-dismiss="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDismissPermissionDialog();
                  }}
                  aria-label="Close"
                  className="min-h-[36px] min-w-[36px] -mr-1.5 -mt-1.5 flex items-center justify-center rounded-lg text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="mt-4 flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-notif-dismiss="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDismissPermissionDialog();
                  }}
                  className="min-h-[42px] px-4 py-2 rounded-xl text-[13px] font-medium text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0"
                >
                  Not now
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAllowNotifications();
                  }}
                  className="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-[13px] font-semibold text-white transition-all whitespace-nowrap shrink-0"
                >
                  Allow
                </button>
              </div>
            </div>
          </motion.aside>
        )}
      </AnimatePresence>

      {/* WhatsApp / imo-style live incoming heads-up notification */}
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.id}
            initial={{opacity: 0, y: -20, scale: 0.97}}
            animate={{opacity: 1, y: 0, scale: 1}}
            exit={{opacity: 0, y: -16, scale: 0.97}}
            transition={{duration: 0.22, ease: [0.16, 1, 0.3, 1]}}
            role="status"
            aria-live="assertive"
            className="fixed left-3 right-3 sm:left-1/2 sm:-translate-x-1/2 sm:w-full sm:max-w-md top-[calc(0.75rem+env(safe-area-inset-top))] z-40 pointer-events-auto"
          >
            <div
              onClick={onClickToast}
              className="rounded-2xl bg-[#161B24]/98 backdrop-blur-xl border border-emerald-500/30 shadow-2xl shadow-black/70 px-3.5 py-3 flex items-center gap-3 cursor-pointer hover:border-emerald-400/45 transition-colors"
            >
              {/* Site saved brand image */}
              <div className="relative w-11 h-11 rounded-full bg-[#1B202B] border border-white/[0.12] overflow-hidden shrink-0">
                <img
                  src={toast.avatarUrl}
                  alt={toast.title}
                  className="w-full h-full object-cover"
                />
                <span className="absolute bottom-0 right-0 w-3 h-3 rounded-full bg-emerald-500 ring-2 ring-[#161B24]" />
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[13px] font-semibold text-[#F3F5F8] truncate">
                    {toast.title}
                  </p>
                  <span className="text-[11px] font-medium text-emerald-400 shrink-0">
                    now
                  </span>
                </div>
                <p className="mt-0.5 text-[13px] text-[#D1D5DB] line-clamp-2 leading-snug">
                  {toast.body}
                </p>
              </div>

              {toast.previewImageUrl && (
                <img
                  src={toast.previewImageUrl}
                  alt=""
                  className="w-10 h-10 rounded-lg object-cover border border-white/[0.1] shrink-0"
                />
              )}

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismissToast();
                }}
                aria-label="Close notification"
                className="min-h-[34px] min-w-[34px] -mr-1 flex items-center justify-center rounded-lg text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.08] transition-colors shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
