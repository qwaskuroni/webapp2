import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Download,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  User,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import {resolveFirestoreVideoUrl} from '../services/firebaseMedia';
import {getMessagingService} from '../services/messagingService';
import type {
  BrandProfile,
  ConversationSummary,
  WelcomeCallConfig,
} from '../types/chat';

interface ChatHeaderProps {
  isOnline: boolean;
  brandProfile: BrandProfile;
  welcomeCallConfig: WelcomeCallConfig;
  conversation?: ConversationSummary | null;
  canInstall?: boolean;
  onInstallApp?: () => void;
  onRefreshSystem?: () => Promise<void> | void;
  onOpenAdmin: () => void;
}

type ActiveCallType = 'audio' | 'video' | null;
type CallPhase =
  | 'ringing'
  | 'connected'
  | 'repeat-disconnecting'
  | 'denied-disconnecting';

const HOLD_DURATION_MS = 20_000;
const FEEDBACK_DELAY_MS = 2_500;

function formatTimer(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export const ChatHeader: React.FC<ChatHeaderProps> = ({
  isOnline,
  brandProfile,
  welcomeCallConfig,
  conversation = null,
  canInstall = false,
  onInstallApp,
  onRefreshSystem,
  onOpenAdmin,
}) => {
  const [holdProgress, setHoldProgress] = useState<number>(0);
  const [isPreviewOpen, setIsPreviewOpen] = useState<boolean>(false);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  const [activeCall, setActiveCall] = useState<ActiveCallType>(null);
  const [callPhase, setCallPhase] = useState<CallPhase>('ringing');
  const [callElapsedSec, setCallElapsedSec] = useState<number>(0);
  const [swappedView, setSwappedView] = useState<boolean>(false);
  const [hasLocalCamera, setHasLocalCamera] = useState<boolean>(false);
  const [remoteVideoUrl, setRemoteVideoUrl] = useState<string>('');
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState<boolean>(true);

  const holdStartRef = useRef<number | null>(null);
  const intervalRef = useRef<number | null>(null);
  const triggeredRef = useRef<boolean>(false);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const ringIntervalRef = useRef<number | null>(null);
  const phaseTimeoutRef = useRef<number | null>(null);
  const callTickIntervalRef = useRef<number | null>(null);
  const isSpeakerOnRef = useRef<boolean>(true);
  const callPhaseRef = useRef<CallPhase>('ringing');
  const activeCallModeRef = useRef<'welcome' | 'custom' | 'repeat' | 'denied'>(
    'welcome',
  );
  const activeCallTypeRef = useRef<ActiveCallType>(null);
  const connectedAtMsRef = useRef<number | null>(null);
  const followUpSentRef = useRef<boolean>(false);
  const callSessionTokenRef = useRef<number>(0);

  const displayName = brandProfile.displayName.trim() || 'Messages';
  const hasLogo = Boolean(brandProfile.logoDataUrl);
  const hasMetFourReplies = Boolean(
    conversation?.welcomeSent &&
      conversation?.secondReplySent &&
      conversation?.thirdReplySent &&
      conversation?.fourthReplySent,
  );
  const hasApprovedCustomCall = Boolean(
    conversation?.codeStatus === 'approved' &&
      conversation?.customCallVideoId &&
      !conversation?.customCallUsed,
  );
  const isVideoCallReady =
    !activeCall &&
    (hasApprovedCustomCall ||
      (hasMetFourReplies && !conversation?.welcomeCallUsed));

  useEffect(() => {
    isSpeakerOnRef.current = isSpeakerOn;
    if (remoteVideoRef.current) {
      remoteVideoRef.current.muted = !isSpeakerOn;
    }
  }, [isSpeakerOn]);

  useEffect(() => {
    callPhaseRef.current = callPhase;
  }, [callPhase]);

  const stopRingtone = useCallback(() => {
    if (ringIntervalRef.current !== null) {
      window.clearInterval(ringIntervalRef.current);
      ringIntervalRef.current = null;
    }
    if (audioCtxRef.current) {
      try {
        void audioCtxRef.current.close();
      } catch {
        // Ignore AudioContext close error
      }
      audioCtxRef.current = null;
    }
  }, []);

  const stopCallResources = useCallback(() => {
    callSessionTokenRef.current += 1;
    stopRingtone();
    if (phaseTimeoutRef.current !== null) {
      window.clearTimeout(phaseTimeoutRef.current);
      phaseTimeoutRef.current = null;
    }
    if (callTickIntervalRef.current !== null) {
      window.clearInterval(callTickIntervalRef.current);
      callTickIntervalRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.pause();
      remoteVideoRef.current.currentTime = 0;
    }
    setHasLocalCamera(false);
  }, [stopRingtone]);

  const startRingtone = useCallback(() => {
    stopRingtone();
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as {webkitAudioContext?: typeof AudioContext})
          .webkitAudioContext;
      if (!AudioCtx) return;

      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;

      const playPulse = () => {
        if (!audioCtxRef.current || ctx.state === 'closed') return;
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => {});
        }
        const now = ctx.currentTime;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.exponentialRampToValueAtTime(0.06, now + 0.05);
        gain.gain.setValueAtTime(0.06, now + 0.75);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.9);
        gain.connect(ctx.destination);

        const osc1 = ctx.createOscillator();
        osc1.type = 'sine';
        osc1.frequency.setValueAtTime(440, now);
        osc1.connect(gain);
        osc1.start(now);
        osc1.stop(now + 0.92);

        const osc2 = ctx.createOscillator();
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(480, now);
        osc2.connect(gain);
        osc2.start(now);
        osc2.stop(now + 0.92);
      };

      playPulse();
      ringIntervalRef.current = window.setInterval(playPulse, 2000);
    } catch {
      // Audio playback blocked or unavailable
    }
  }, [stopRingtone]);

  const finishAndCloseCall = useCallback(
    (followUp?: 'afterCall' | 'repeatCall') => {
      const finishedCallType = activeCallTypeRef.current;
      const finishedMode = activeCallModeRef.current;
      const connectedAtMs = connectedAtMsRef.current;

      activeCallTypeRef.current = null;
      connectedAtMsRef.current = null;

      stopCallResources();
      setActiveCall(null);
      setCallPhase('ringing');
      setCallElapsedSec(0);
      setSwappedView(false);
      setRemoteVideoUrl('');

      const service = getMessagingService();
      if (finishedCallType && finishedMode !== 'denied') {
        const durationSec = connectedAtMs
          ? Math.max(1, Math.round((Date.now() - connectedAtMs) / 1000))
          : 0;
        const outcome = connectedAtMs
          ? 'completed'
          : finishedMode === 'repeat'
            ? 'missed'
            : 'cancelled';

        void service
          .logCustomerCall(finishedCallType, durationSec, outcome)
          .finally(() => {
            if (followUp && !followUpSentRef.current) {
              followUpSentRef.current = true;
              void service.triggerCallFollowUp(followUp);
            }
          });
        return;
      }

      if (followUp && !followUpSentRef.current && finishedMode !== 'denied') {
        followUpSentRef.current = true;
        void service.triggerCallFollowUp(followUp);
      }
    },
    [stopCallResources],
  );

  const handleManualHangup = useCallback(() => {
    if (activeCall === 'video') {
      if (callPhaseRef.current === 'connected') {
        finishAndCloseCall(
          activeCallModeRef.current === 'welcome' ? 'afterCall' : undefined,
        );
        return;
      }
      if (callPhaseRef.current === 'repeat-disconnecting') {
        finishAndCloseCall('repeatCall');
        return;
      }
      if (callPhaseRef.current === 'denied-disconnecting') {
        finishAndCloseCall(undefined);
        return;
      }
    }
    finishAndCloseCall();
  }, [activeCall, finishAndCloseCall]);

  // Bind local camera stream whenever video element mounts
  useEffect(() => {
    if (localVideoRef.current && localStreamRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
    }
  }, [activeCall, hasLocalCamera]);

  const startVideoCall = useCallback(async () => {
    if (activeCall) return;

    stopCallResources();
    followUpSentRef.current = false;
    const token = callSessionTokenRef.current;

    setIsMuted(false);
    setIsSpeakerOn(true);
    isSpeakerOnRef.current = true;
    setSwappedView(false);
    setCallElapsedSec(0);

    const service = getMessagingService();
    const customCall = await service.getActiveCustomCall();
    if (callSessionTokenRef.current !== token) return;

    if (customCall) {
      activeCallModeRef.current = 'custom';
      activeCallTypeRef.current = 'video';
      connectedAtMsRef.current = null;
      setRemoteVideoUrl(customCall.videoUrl || '');
      setActiveCall('video');
      setCallPhase('ringing');
      callPhaseRef.current = 'ringing';
      startRingtone();

      if (navigator.mediaDevices?.getUserMedia) {
        void navigator.mediaDevices
          .getUserMedia({video: {facingMode: 'user'}, audio: false})
          .then((stream) => {
            if (callSessionTokenRef.current !== token) {
              stream.getTracks().forEach((t) => t.stop());
              return;
            }
            localStreamRef.current = stream;
            if (localVideoRef.current) {
              localVideoRef.current.srcObject = stream;
            }
            setHasLocalCamera(true);
          })
          .catch(() => {
            setHasLocalCamera(false);
          });
      }

      let resolvedCustomUrl = customCall.videoUrl || '';
      if (!resolvedCustomUrl && customCall.videoId) {
        resolvedCustomUrl =
          (await resolveFirestoreVideoUrl(
            customCall.videoId,
            customCall.videoMimeType,
          )) || '';
        if (callSessionTokenRef.current !== token) return;
        if (resolvedCustomUrl) {
          setRemoteVideoUrl(resolvedCustomUrl);
        }
      }

      const ringMs = Math.max(1, welcomeCallConfig.ringDurationSec || 5) * 1000;
      const maxCallSec = Math.max(1, Math.round(customCall.durationMin)) * 60;

      phaseTimeoutRef.current = window.setTimeout(() => {
        if (callSessionTokenRef.current !== token) return;

        stopRingtone();
        connectedAtMsRef.current = Date.now();
        setCallPhase('connected');
        callPhaseRef.current = 'connected';
        setCallElapsedSec(0);

        void service.markCustomCallUsed();
        void service.markWelcomeCallUsed();

        const remoteEl = remoteVideoRef.current;
        if (remoteEl && (resolvedCustomUrl || remoteEl.src)) {
          remoteEl.currentTime = 0;
          remoteEl.muted = !isSpeakerOnRef.current;
          void remoteEl.play().catch(() => {
            remoteEl.muted = true;
            setIsSpeakerOn(false);
            isSpeakerOnRef.current = false;
            void remoteEl.play().catch(() => {});
          });
        }

        const startTime = Date.now();
        callTickIntervalRef.current = window.setInterval(() => {
          if (callSessionTokenRef.current !== token) return;
          const elapsed = Math.floor((Date.now() - startTime) / 1000);
          if (elapsed >= maxCallSec) {
            finishAndCloseCall(undefined);
            return;
          }
          setCallElapsedSec(elapsed);
        }, 250);
      }, ringMs);
      return;
    }

    const isFourRepliesFromProp = Boolean(
      conversation?.welcomeSent &&
        conversation?.secondReplySent &&
        conversation?.thirdReplySent &&
        conversation?.fourthReplySent,
    );
    const fourRepliesCompleted =
      isFourRepliesFromProp || (await service.hasCompletedFourReplies());
    if (callSessionTokenRef.current !== token) return;

    if (!fourRepliesCompleted) {
      activeCallModeRef.current = 'denied';
      activeCallTypeRef.current = 'video';
      connectedAtMsRef.current = null;
      setActiveCall('video');
      setCallPhase('denied-disconnecting');
      callPhaseRef.current = 'denied-disconnecting';
      startRingtone();

      phaseTimeoutRef.current = window.setTimeout(() => {
        if (callSessionTokenRef.current !== token) return;
        finishAndCloseCall(undefined);
      }, 1700);
      return;
    }

    setRemoteVideoUrl(welcomeCallConfig.videoUrl || '');
    const alreadyUsed = await service.hasUsedWelcomeCall();
    if (callSessionTokenRef.current !== token) return;

    const hasWelcomeVideo =
      welcomeCallConfig.enabled &&
      Boolean(welcomeCallConfig.videoId || welcomeCallConfig.videoUrl);

    if (alreadyUsed) {
      activeCallModeRef.current = 'repeat';
      activeCallTypeRef.current = 'video';
      connectedAtMsRef.current = null;
      // 2nd+ call: brief calling screen, auto-disconnect, and send repeatCall reply
      setActiveCall('video');
      setCallPhase('repeat-disconnecting');
      callPhaseRef.current = 'repeat-disconnecting';
      startRingtone();

      phaseTimeoutRef.current = window.setTimeout(() => {
        if (callSessionTokenRef.current !== token) return;
        finishAndCloseCall('repeatCall');
      }, 1700);
      return;
    }

    activeCallModeRef.current = 'welcome';
    activeCallTypeRef.current = 'video';
    connectedAtMsRef.current = null;
    // 1st call: ring for ringDurationSec (default 5s), show own camera PiP, then play saved video for callDurationSec (default 30s)
    setActiveCall('video');
    setCallPhase('ringing');
    callPhaseRef.current = 'ringing';
    startRingtone();

    // Start front camera preview in corner PiP
    if (navigator.mediaDevices?.getUserMedia) {
      void navigator.mediaDevices
        .getUserMedia({video: {facingMode: 'user'}, audio: false})
        .then((stream) => {
          if (callSessionTokenRef.current !== token) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          localStreamRef.current = stream;
          if (localVideoRef.current) {
            localVideoRef.current.srcObject = stream;
          }
          setHasLocalCamera(true);
        })
        .catch(() => {
          setHasLocalCamera(false);
        });
    }

    let resolvedUrl = welcomeCallConfig.videoUrl || '';
    if (!resolvedUrl && welcomeCallConfig.videoId) {
      resolvedUrl =
        (await resolveFirestoreVideoUrl(
          welcomeCallConfig.videoId,
          welcomeCallConfig.videoMimeType,
        )) || '';
      if (callSessionTokenRef.current !== token) return;
      if (resolvedUrl) {
        setRemoteVideoUrl(resolvedUrl);
      }
    }

    const ringMs = Math.max(1, welcomeCallConfig.ringDurationSec || 5) * 1000;
    const maxCallSec = Math.max(5, welcomeCallConfig.callDurationSec || 30);

    phaseTimeoutRef.current = window.setTimeout(() => {
      if (callSessionTokenRef.current !== token) return;

      stopRingtone();
      connectedAtMsRef.current = Date.now();
      setCallPhase('connected');
      callPhaseRef.current = 'connected';
      setCallElapsedSec(0);

      if (hasWelcomeVideo) {
        void service.markWelcomeCallUsed();
      }

      const remoteEl = remoteVideoRef.current;
      if (remoteEl && (resolvedUrl || remoteEl.src)) {
        remoteEl.currentTime = 0;
        remoteEl.muted = !isSpeakerOnRef.current;
        void remoteEl.play().catch(() => {
          remoteEl.muted = true;
          setIsSpeakerOn(false);
          isSpeakerOnRef.current = false;
          void remoteEl.play().catch(() => {});
        });
      }

      const startTime = Date.now();
      callTickIntervalRef.current = window.setInterval(() => {
        if (callSessionTokenRef.current !== token) return;
        const elapsed = Math.floor((Date.now() - startTime) / 1000);
        if (elapsed >= maxCallSec) {
          finishAndCloseCall(hasWelcomeVideo ? 'afterCall' : undefined);
          return;
        }
        setCallElapsedSec(elapsed);
      }, 250);
    }, ringMs);
  }, [
    activeCall,
    conversation,
    finishAndCloseCall,
    startRingtone,
    stopCallResources,
    stopRingtone,
    welcomeCallConfig,
  ]);

  const startAudioCall = useCallback(async () => {
    if (activeCall) return;
    stopCallResources();
    followUpSentRef.current = false;
    const token = callSessionTokenRef.current;

    const service = getMessagingService();
    const isFourRepliesFromProp = Boolean(
      conversation?.welcomeSent &&
        conversation?.secondReplySent &&
        conversation?.thirdReplySent &&
        conversation?.fourthReplySent,
    );
    const fourRepliesCompleted =
      isFourRepliesFromProp || (await service.hasCompletedFourReplies());
    if (callSessionTokenRef.current !== token) return;

    setIsMuted(false);
    setIsSpeakerOn(true);

    if (!fourRepliesCompleted) {
      activeCallModeRef.current = 'denied';
      activeCallTypeRef.current = 'audio';
      connectedAtMsRef.current = null;
      setCallPhase('denied-disconnecting');
      callPhaseRef.current = 'denied-disconnecting';
      setActiveCall('audio');
      startRingtone();

      phaseTimeoutRef.current = window.setTimeout(() => {
        if (callSessionTokenRef.current !== token) return;
        finishAndCloseCall(undefined);
      }, 1700);
      return;
    }

    activeCallModeRef.current = 'welcome';
    activeCallTypeRef.current = 'audio';
    connectedAtMsRef.current = null;
    setCallPhase('ringing');
    callPhaseRef.current = 'ringing';
    setActiveCall('audio');
    startRingtone();
  }, [
    activeCall,
    conversation,
    finishAndCloseCall,
    startRingtone,
    stopCallResources,
  ]);

  const cancelHold = useCallback(() => {
    if (intervalRef.current !== null) {
      window.clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    holdStartRef.current = null;
    triggeredRef.current = false;
    setHoldProgress(0);
  }, []);

  useEffect(() => {
    return () => {
      if (intervalRef.current !== null) {
        window.clearInterval(intervalRef.current);
      }
      stopCallResources();
    };
  }, [stopCallResources]);

  useEffect(() => {
    if (!isPreviewOpen && !activeCall) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsPreviewOpen(false);
        if (activeCall) {
          handleManualHangup();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPreviewOpen, activeCall, handleManualHangup]);

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }

    cancelHold();
    holdStartRef.current = Date.now();
    triggeredRef.current = false;

    intervalRef.current = window.setInterval(() => {
      if (holdStartRef.current === null) return;
      const elapsed = Date.now() - holdStartRef.current;

      if (elapsed >= HOLD_DURATION_MS) {
        if (!triggeredRef.current) {
          triggeredRef.current = true;
          cancelHold();
          onOpenAdmin();
        }
        return;
      }

      if (elapsed >= FEEDBACK_DELAY_MS) {
        setHoldProgress(Math.min(1, elapsed / HOLD_DURATION_MS));
      }
    }, 100);
  };

  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - holdProgress);

  const showLiveVideoLayout =
    activeCall === 'video' &&
    (callPhase === 'ringing' || callPhase === 'connected');

  const pipClassName =
    'absolute top-[calc(1rem+env(safe-area-inset-top))] right-4 w-28 h-40 sm:w-32 sm:h-44 rounded-2xl overflow-hidden border border-white/25 shadow-2xl z-20 bg-[#151922] cursor-pointer active:scale-[0.97] transition-all';
  const fullScreenClassName =
    'absolute inset-0 w-full h-full z-0 bg-[#0A0F14]';

  return (
    <>
      <header className="shrink-0 z-20 bg-[#11141B]/95 backdrop-blur-md border-b border-white/[0.08] pt-[env(safe-area-inset-top)]">
        <div className="flex items-center justify-between gap-3 h-14 px-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => setIsPreviewOpen(true)}
                aria-label={`View ${displayName} profile photo`}
                className="w-10 h-10 rounded-full bg-[#1B202B] border border-white/[0.1] overflow-hidden flex items-center justify-center text-[#9CA3AF] hover:border-white/[0.24] active:scale-[0.97] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0099FF]"
              >
                {hasLogo ? (
                  <img
                    src={brandProfile.logoDataUrl}
                    alt={displayName}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <User className="w-5 h-5 stroke-[1.75]" />
                )}
              </button>

              {/* Online green icon with expanded invisible 44px touch area for reliable 20s hold */}
              <button
                type="button"
                onClick={(e) => e.stopPropagation()}
                onPointerDown={handlePointerDown}
                onPointerUp={cancelHold}
                onPointerCancel={cancelHold}
                onContextMenu={(e) => e.preventDefault()}
                aria-label={isOnline ? 'Online status' : 'Offline status'}
                className="absolute -bottom-3 -right-3 z-10 w-10 h-10 flex items-center justify-center touch-none select-none focus:outline-none cursor-default"
              >
                {holdProgress > 0 && (
                  <svg
                    className="w-5 h-5 -rotate-90 pointer-events-none"
                    viewBox="0 0 22 22"
                    aria-hidden="true"
                  >
                    <circle
                      cx="11"
                      cy="11"
                      r={radius}
                      fill="none"
                      stroke="rgba(16, 185, 129, 0.25)"
                      strokeWidth="2"
                    />
                    <circle
                      cx="11"
                      cy="11"
                      r={radius}
                      fill="none"
                      stroke="#34D399"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeDasharray={circumference}
                      strokeDashoffset={dashOffset}
                    />
                  </svg>
                )}
                <span
                  className={`absolute w-3 h-3 rounded-full ring-2 ring-[#11141B] ${
                    isOnline ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
              </button>
            </div>

            <div className="min-w-0">
              <h1 className="text-[15px] sm:text-base font-semibold tracking-[-0.01em] text-[#F3F5F8] truncate">
                {displayName}
              </h1>
              <p className="text-xs text-[#9CA3AF] leading-tight">
                {isOnline ? 'Online' : 'Offline'}
              </p>
            </div>
          </div>

          {/* Install App (when not installed) + System Refresh + Video Call & Audio Call Icons */}
          <div className="flex items-center gap-0.5 sm:gap-1 -mr-2 shrink-0">
            {canInstall && onInstallApp && (
              <button
                type="button"
                onClick={onInstallApp}
                aria-label="Install app to home screen"
                title="Add to Home Screen"
                className="min-h-[44px] min-w-[40px] sm:min-w-[44px] flex items-center justify-center rounded-full text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/12 active:scale-[0.95] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70"
              >
                <Download className="w-[19px] h-[19px] stroke-[2]" />
              </button>
            )}

            {onRefreshSystem && (
              <button
                type="button"
                disabled={isRefreshing}
                onClick={() => {
                  if (isRefreshing) return;
                  setIsRefreshing(true);
                  void Promise.resolve(onRefreshSystem()).finally(() => {
                    window.setTimeout(() => setIsRefreshing(false), 700);
                  });
                }}
                aria-label="Refresh connection and sync data"
                title="Refresh connection & sync data"
                className="min-h-[44px] min-w-[40px] sm:min-w-[44px] flex items-center justify-center rounded-full text-[#E5E7EB] hover:text-white hover:bg-white/[0.08] active:scale-[0.95] disabled:opacity-60 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70"
              >
                <RefreshCw
                  className={`w-[18px] h-[18px] stroke-[1.9] ${
                    isRefreshing ? 'animate-spin text-emerald-400' : ''
                  }`}
                />
              </button>
            )}

            <button
              type="button"
              onClick={() => void startVideoCall()}
              aria-label={
                isVideoCallReady ? 'Video call available' : 'Video call'
              }
              title={
                isVideoCallReady
                  ? 'Video call is now available'
                  : 'Video call'
              }
              className={`relative min-h-[44px] min-w-[42px] sm:min-w-[44px] flex items-center justify-center rounded-full active:scale-[0.95] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70 ${
                isVideoCallReady
                  ? 'bg-emerald-500/15 text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/24 ring-1 ring-emerald-400/40'
                  : 'text-[#E5E7EB] hover:text-white hover:bg-white/[0.08]'
              }`}
            >
              {isVideoCallReady && (
                <>
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-1.5 rounded-full bg-emerald-400/30 animate-ping"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-2 right-2 w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-[#11141B]"
                  />
                </>
              )}
              <Video className="relative w-[21px] h-[21px] stroke-[1.85]" />
            </button>

            <button
              type="button"
              onClick={() => void startAudioCall()}
              aria-label="Audio call"
              title="Audio call"
              className="min-h-[44px] min-w-[42px] sm:min-w-[44px] flex items-center justify-center rounded-full text-[#E5E7EB] hover:text-white hover:bg-white/[0.08] active:scale-[0.95] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70"
            >
              <Phone className="w-[19px] h-[19px] stroke-[1.9]" />
            </button>
          </div>
        </div>
      </header>

      {/* Profile Photo Preview Modal */}
      <AnimatePresence>
        {isPreviewOpen && (
          <motion.div
            initial={{opacity: 0}}
            animate={{opacity: 1}}
            exit={{opacity: 0}}
            transition={{duration: 0.16}}
            onClick={() => setIsPreviewOpen(false)}
            role="dialog"
            aria-modal="true"
            aria-label={`${displayName} profile preview`}
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-5"
          >
            <motion.div
              initial={{opacity: 0, scale: 0.94}}
              animate={{opacity: 1, scale: 1}}
              exit={{opacity: 0, scale: 0.94}}
              transition={{duration: 0.18, ease: [0.16, 1, 0.3, 1]}}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-3xl bg-[#13161D] border border-white/[0.1] overflow-hidden shadow-2xl"
            >
              <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-3">
                <span className="text-sm font-semibold text-[#F3F5F8] truncate">
                  {displayName}
                </span>
                <button
                  type="button"
                  onClick={() => setIsPreviewOpen(false)}
                  aria-label="Close photo preview"
                  className="min-h-[36px] min-w-[36px] rounded-full flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.08] transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 flex items-center justify-center bg-[#0B0D11]">
                {hasLogo ? (
                  <img
                    src={brandProfile.logoDataUrl}
                    alt={displayName}
                    className="max-h-[60dvh] w-full object-contain rounded-2xl"
                  />
                ) : (
                  <div className="w-36 h-36 rounded-full bg-[#1B202B] border border-white/[0.1] flex items-center justify-center text-[#9CA3AF]">
                    <User className="w-16 h-16 stroke-[1.5]" />
                  </div>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* WhatsApp-style Audio / Video Call Screen */}
      <AnimatePresence>
        {activeCall && (
          <motion.div
            initial={{opacity: 0, y: 16}}
            animate={{opacity: 1, y: 0}}
            exit={{opacity: 0, y: 16}}
            transition={{duration: 0.2, ease: [0.16, 1, 0.3, 1]}}
            role="dialog"
            aria-modal="true"
            aria-label={`${activeCall === 'video' ? 'Video' : 'Voice'} call`}
            className="fixed inset-0 z-50 bg-[#0A0F14] overflow-hidden flex flex-col justify-between"
          >
            {/* Swappable Remote Video + Local Camera Preview Layers */}
            {showLiveVideoLayout && (
              <>
                {/* Remote Saved Welcome Video Layer */}
                <div
                  role={swappedView ? 'button' : undefined}
                  tabIndex={swappedView ? 0 : undefined}
                  aria-label={swappedView ? 'Swap camera views' : undefined}
                  onClick={
                    swappedView
                      ? () => setSwappedView((prev) => !prev)
                      : undefined
                  }
                  onKeyDown={
                    swappedView
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSwappedView((prev) => !prev);
                          }
                        }
                      : undefined
                  }
                  className={swappedView ? pipClassName : fullScreenClassName}
                >
                  {remoteVideoUrl ? (
                    <video
                      ref={remoteVideoRef}
                      src={remoteVideoUrl}
                      playsInline
                      loop
                      preload="auto"
                      className={`w-full h-full object-cover transition-opacity duration-300 ${
                        callPhase === 'connected' ? 'opacity-100' : 'opacity-0'
                      }`}
                    />
                  ) : null}

                  {/* Ringing / Avatar backdrop when ringing or if no video */}
                  {(callPhase === 'ringing' || !remoteVideoUrl) && (
                    <div className="absolute inset-0 flex items-center justify-center bg-[#0A0F14]">
                      <div className="relative flex items-center justify-center">
                        <span
                          className={`absolute rounded-full border border-emerald-500/25 animate-ping ${
                            swappedView ? 'w-16 h-16' : 'w-40 h-40'
                          }`}
                        />
                        <div
                          className={`relative rounded-full bg-[#1B202B] border border-white/[0.14] overflow-hidden flex items-center justify-center text-[#9CA3AF] shadow-2xl ${
                            swappedView ? 'w-14 h-14' : 'w-32 h-32'
                          }`}
                        >
                          {hasLogo ? (
                            <img
                              src={brandProfile.logoDataUrl}
                              alt={displayName}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <User
                              className={
                                swappedView
                                  ? 'w-7 h-7 stroke-[1.5]'
                                  : 'w-14 h-14 stroke-[1.5]'
                              }
                            />
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {!swappedView && callPhase === 'connected' && (
                    <div className="pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/70 to-transparent" />
                  )}
                </div>

                {/* Customer Own Front Camera Preview Layer (Tap to Swap) */}
                <div
                  role={!swappedView ? 'button' : undefined}
                  tabIndex={!swappedView ? 0 : undefined}
                  aria-label={!swappedView ? 'Swap camera views' : undefined}
                  onClick={
                    !swappedView
                      ? () => setSwappedView((prev) => !prev)
                      : undefined
                  }
                  onKeyDown={
                    !swappedView
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSwappedView((prev) => !prev);
                          }
                        }
                      : undefined
                  }
                  className={swappedView ? fullScreenClassName : pipClassName}
                >
                  <video
                    ref={localVideoRef}
                    autoPlay
                    playsInline
                    muted
                    className={`w-full h-full object-cover -scale-x-100 ${
                      hasLocalCamera ? 'opacity-100' : 'opacity-0'
                    }`}
                  />

                  {!hasLocalCamera && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[#161B24] text-[#9CA3AF]">
                      <User className="w-8 h-8 stroke-[1.5]" />
                      <span className="text-[11px]">You</span>
                    </div>
                  )}

                  {swappedView && (
                    <div className="pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/70 to-transparent" />
                  )}
                </div>
              </>
            )}

            {/* Top Call Status Header */}
            <div className="relative z-10 pt-[calc(2.5rem+env(safe-area-inset-top))] px-6 text-center pointer-events-none">
              <div
                className={
                  showLiveVideoLayout
                    ? 'max-w-[calc(100%-8.5rem)] mr-auto text-left sm:max-w-none sm:text-center sm:mx-auto'
                    : ''
                }
              >
                <p className="text-xs font-medium uppercase tracking-wider text-emerald-400">
                  {activeCall === 'video' ? 'Video Call' : 'Voice Call'}
                </p>
                <h2 className="mt-1 text-xl font-semibold text-[#F3F5F8] truncate drop-shadow">
                  {displayName}
                </h2>
                <p
                  className={`mt-0.5 text-sm tabular-nums drop-shadow ${
                    callPhase === 'denied-disconnecting'
                      ? 'text-rose-300 font-medium'
                      : 'text-[#D1D5DB]'
                  }`}
                >
                  {callPhase === 'denied-disconnecting'
                    ? 'Call declined · Disconnecting...'
                    : callPhase === 'repeat-disconnecting'
                      ? 'Unavailable · Disconnecting...'
                      : callPhase === 'connected'
                        ? formatTimer(callElapsedSec)
                        : isOnline
                          ? 'Ringing...'
                          : 'Offline'}
                </p>
              </div>
            </div>

            {/* Center Avatar for Audio Call or Repeat-Call Disconnecting */}
            {!showLiveVideoLayout && (
              <div className="relative z-10 flex items-center justify-center">
                <span className="absolute w-40 h-40 rounded-full border border-emerald-500/20 animate-ping" />
                <div className="relative w-32 h-32 rounded-full bg-[#1B202B] border border-white/[0.14] overflow-hidden flex items-center justify-center text-[#9CA3AF] shadow-2xl">
                  {hasLogo ? (
                    <img
                      src={brandProfile.logoDataUrl}
                      alt={displayName}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <User className="w-14 h-14 stroke-[1.5]" />
                  )}
                </div>
              </div>
            )}

            {/* Bottom Call Controls */}
            <div className="relative z-10 px-6 pb-[calc(2.25rem+env(safe-area-inset-bottom))] flex justify-center">
              <div className="w-full max-w-xs rounded-3xl bg-[#161B24]/90 backdrop-blur-md border border-white/[0.1] px-6 py-4 flex items-center justify-around shadow-2xl">
                <button
                  type="button"
                  onClick={() => setIsSpeakerOn((prev) => !prev)}
                  aria-label={
                    isSpeakerOn ? 'Turn speaker off' : 'Turn speaker on'
                  }
                  className={`w-12 h-12 rounded-full flex items-center justify-center transition-colors ${
                    isSpeakerOn
                      ? 'bg-white text-[#0B0D11]'
                      : 'bg-white/[0.1] text-[#F3F5F8] hover:bg-white/[0.16]'
                  }`}
                >
                  {isSpeakerOn ? (
                    <Volume2 className="w-5 h-5" />
                  ) : (
                    <VolumeX className="w-5 h-5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setIsMuted((prev) => !prev)}
                  aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                  className={`w-12 h-12 rounded-full flex items-center justify-center transition-colors ${
                    isMuted
                      ? 'bg-white text-[#0B0D11]'
                      : 'bg-white/[0.1] text-[#F3F5F8] hover:bg-white/[0.16]'
                  }`}
                >
                  {isMuted ? (
                    <MicOff className="w-5 h-5" />
                  ) : (
                    <Mic className="w-5 h-5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleManualHangup}
                  aria-label="End call"
                  className="w-12 h-12 rounded-full bg-rose-600 hover:bg-rose-500 active:scale-95 text-white flex items-center justify-center transition-all shadow-lg shadow-rose-900/40"
                >
                  <PhoneOff className="w-5 h-5" />
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
