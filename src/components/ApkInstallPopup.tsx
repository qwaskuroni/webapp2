import React from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import type {AndroidApkConfig} from '../types/chat';

export type ApkDownloadStage = 'downloading' | 'ready';

interface ApkInstallPopupProps {
  stage: ApkDownloadStage | null;
  apkInfo: AndroidApkConfig;
  appIconUrl?: string;
  fallbackAppName?: string;
  onDownloadAgain: () => void;
  onClose: () => void;
}

function formatApkSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const ApkInstallPopup: React.FC<ApkInstallPopupProps> = ({
  stage,
  apkInfo,
  appIconUrl,
  fallbackAppName,
  onDownloadAgain,
  onClose,
}) => {
  const displayAppName =
    apkInfo.appName.trim() || fallbackAppName?.trim() || 'Android App';
  const sizeLabel = formatApkSize(apkInfo.sizeBytes);

  return (
    <AnimatePresence>
      {stage && (
        <motion.div
          initial={{opacity: 0}}
          animate={{opacity: 1}}
          exit={{opacity: 0}}
          transition={{duration: 0.16}}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-3 sm:p-5"
          role="dialog"
          aria-modal="true"
          aria-labelledby="apk-install-dialog-title"
        >
          <motion.div
            initial={{y: 24, opacity: 0, scale: 0.97}}
            animate={{y: 0, opacity: 1, scale: 1}}
            exit={{y: 16, opacity: 0, scale: 0.97}}
            transition={{duration: 0.2, ease: [0.16, 1, 0.3, 1]}}
            className="w-full max-w-sm rounded-2xl bg-[#141822] border border-white/[0.12] shadow-2xl overflow-hidden"
          >
            {/* Top App Header */}
            <div className="p-4 border-b border-white/[0.08] flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                {appIconUrl ? (
                  <img
                    src={appIconUrl}
                    alt={displayAppName}
                    className="w-12 h-12 rounded-2xl border border-white/[0.12] object-cover shrink-0 bg-[#0B0D11]"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                    <Smartphone className="w-6 h-6 stroke-[1.8]" />
                  </div>
                )}

                <div className="min-w-0">
                  <h2
                    id="apk-install-dialog-title"
                    className="text-[15px] font-semibold text-[#F3F5F8] truncate"
                  >
                    {stage === 'downloading'
                      ? `Downloading ${displayAppName}`
                      : `Install ${displayAppName}`}
                  </h2>
                  <p className="mt-0.5 text-xs text-[#9CA3AF] truncate">
                    {apkInfo.fileName || 'app-release.apk'}
                    {apkInfo.version ? ` · v${apkInfo.version}` : ''}
                    {sizeLabel ? ` · ${sizeLabel}` : ''}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="min-h-[36px] min-w-[36px] -mr-1 -mt-1 flex items-center justify-center rounded-xl text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] transition-colors shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Body */}
            <div className="p-4 space-y-4">
              {stage === 'downloading' ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-emerald-300 font-medium flex items-center gap-1.5">
                      <Download className="w-3.5 h-3.5 animate-bounce" />
                      <span>Starting APK download...</span>
                    </span>
                    {sizeLabel && (
                      <span className="text-[#9CA3AF] tabular-nums">
                        {sizeLabel}
                      </span>
                    )}
                  </div>

                  <div className="h-2 w-full rounded-full bg-white/[0.08] overflow-hidden">
                    <motion.div
                      initial={{width: '12%'}}
                      animate={{width: '100%'}}
                      transition={{duration: 2.1, ease: 'easeInOut'}}
                      className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-sky-400"
                    />
                  </div>

                  <p className="text-xs text-[#9CA3AF] leading-relaxed">
                    Your Android package is downloading automatically. As soon as
                    the file finishes downloading, tap <strong className="text-[#F3F5F8]">Open</strong>{' '}
                    to install.
                  </p>
                </div>
              ) : (
                <div className="space-y-3.5">
                  <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 p-3 flex items-start gap-2.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-emerald-200">
                        APK Download Triggered
                      </p>
                      <p className="mt-0.5 text-xs text-emerald-100/80 leading-relaxed">
                        Once your browser notification finishes downloading, tap{' '}
                        <strong className="text-white">Open</strong> to see the Android
                        install &amp; permission popup.
                      </p>
                    </div>
                  </div>

                  <ol className="space-y-2.5 text-xs text-[#D1D5DB] leading-relaxed">
                    <li className="flex items-start gap-2.5">
                      <span className="w-5 h-5 rounded-full bg-[#0099FF]/20 border border-[#0099FF]/30 text-[11px] font-semibold text-[#38BDF8] flex items-center justify-center shrink-0 mt-0.5">
                        1
                      </span>
                      <span>
                        Tap <strong className="text-[#F3F5F8]">Open</strong> on the
                        bottom Chrome download bar (or open{' '}
                        <strong className="text-[#F3F5F8]">Downloads / Files</strong>{' '}
                        and tap{' '}
                        <span className="text-[#F3F5F8] font-medium">
                          {apkInfo.fileName || 'app.apk'}
                        </span>
                        ).
                      </span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <span className="w-5 h-5 rounded-full bg-amber-500/20 border border-amber-500/30 text-[11px] font-semibold text-amber-300 flex items-center justify-center shrink-0 mt-0.5">
                        2
                      </span>
                      <span>
                        If Android asks for{' '}
                        <strong className="text-[#F3F5F8]">
                          Install unknown apps
                        </strong>{' '}
                        permission, tap{' '}
                        <strong className="text-[#F3F5F8]">
                          Settings → Allow from this source
                        </strong>
                        .
                      </span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <span className="w-5 h-5 rounded-full bg-emerald-500/20 border border-emerald-500/30 text-[11px] font-semibold text-emerald-300 flex items-center justify-center shrink-0 mt-0.5">
                        3
                      </span>
                      <span>
                        Tap <strong className="text-[#F3F5F8]">Install</strong> to
                        complete installation and open {displayAppName}.
                      </span>
                    </li>
                  </ol>

                  {apkInfo.releaseNote && (
                    <div className="rounded-xl bg-white/[0.04] border border-white/[0.08] px-3 py-2 text-xs text-[#CBD5E1] flex items-start gap-2">
                      <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                      <p className="leading-relaxed">{apkInfo.releaseNote}</p>
                    </div>
                  )}
                </div>
              )}

              <div className="pt-1 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-4 rounded-xl text-xs font-medium text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] transition-colors whitespace-nowrap"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={onDownloadAgain}
                  className="min-h-[42px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-all whitespace-nowrap"
                >
                  {stage === 'downloading' ? (
                    <>
                      <Download className="w-3.5 h-3.5" />
                      <span>Download APK</span>
                    </>
                  ) : (
                    <>
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Download Again</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
