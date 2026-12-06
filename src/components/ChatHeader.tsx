import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Download,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  SwitchCamera,
  User,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import {
  prefetchVideoForInstantPlayback,
  resolveVideoUrlFast,
  setLiveVideoCallPriority,
} from '../services/firebaseMedia';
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
  isApkDownload?: boolean;
  onInstallApp?: () => void;
  onRefreshSystem?: () => Promise<void> | void;
}

type ActiveCallType = 'audio' | 'video' | null;
type CallPhase =
  | 'ringing'
  | 'connecting'
  | 'connected'
  | 'repeat-disconnecting'
  | 'denied-disconnecting';

type ScreenWakeLockSentinel = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: {
    request: (type: 'screen') => Promise<ScreenWakeLockSentinel>;
  };
};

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
  isApkDownload = false,
  onInstallApp,
  onRefreshSystem,
}) => {
  const [isPreviewOpen, setIsPreviewOpen] = useState<boolean>(false);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  const [activeCall, setActiveCall] = useState<ActiveCallType>(null);
  const [callPhase, setCallPhase] = useState<CallPhase>('ringing');
  const [callElapsedSec, setCallElapsedSec] = useState<number>(0);
  const [swappedView, setSwappedView] = useState<boolean>(false);
  const [hasLocalCamera, setHasLocalCamera] = useState<boolean>(false);
  const [isLocalCameraOff, setIsLocalCameraOff] = useState<boolean>(false);
  const [cameraFacingMode, setCameraFacingMode] = useState<'user' | 'environment'>(
    'user',
  );
  const [isSwitchingCamera, setIsSwitchingCamera] = useState<boolean>(false);
  const [remoteVideoUrl, setRemoteVideoUrl] = useState<string>('');
  const [isRemoteVideoFrameReady, setIsRemoteVideoFrameReady] =
    useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState<boolean>(true);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const ringIntervalRef = useRef<number | null>(null);
  const phaseTimeoutRef = useRef<number | null>(null);
  const callTickIntervalRef = useRef<number | null>(null);
  const callStatusHeartbeatRef = useRef<number | null>(null);
  const wakeLockRef = useRef<ScreenWakeLockSentinel | null>(null);
  const activeCallStateRef = useRef<ActiveCallType>(null);
  const isSpeakerOnRef = useRef<boolean>(true);
  const callPhaseRef = useRef<CallPhase>('ringing');
  const activeCallModeRef = useRef<'welcome' | 'custom' | 'repeat' | 'denied'>(
    'welcome',
  );
  const activeCallTypeRef = useRef<ActiveCallType>(null);
  const connectedAtMsRef = useRef<number | null>(null);
  const followUpSentRef = useRef<boolean>(false);
  const callSessionTokenRef = useRef<number>(0);
  const cameraOpTokenRef = useRef<number>(0);
  const cameraFacingModeRef = useRef<'user' | 'environment'>('user');
  const isLocalCameraOffRef = useRef<boolean>(false);
  const prewarmedTokenRef = useRef<number>(-1);
  const videoFrameCleanupRef = useRef<(() => void) | null>(null);
  const prefetchedVideoUrlsRef = useRef<Record<string, string>>({});

  const displayName = brandProfile.displayName.trim() || 'Messages';
  const hasLogo = Boolean(brandProfile.logoDataUrl);
  const isBlocked = Boolean(conversation?.blocked);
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
    !isBlocked &&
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

  const stopLocalCameraStream = useCallback(() => {
    cameraOpTokenRef.current += 1;
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    setHasLocalCamera(false);
  }, []);

  useEffect(() => {
    activeCallStateRef.current = activeCall;
  }, [activeCall]);

  const releaseScreenWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) {
      try {
        void sentinel.release().catch(() => {});
      } catch {
        // Ignore wakeLock release failure
      }
    }
  }, []);

  const acquireScreenWakeLock = useCallback(async () => {
    if (typeof navigator === 'undefined') return;
    const nav = navigator as NavigatorWithWakeLock;
    if (!nav.wakeLock || typeof nav.wakeLock.request !== 'function') return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;

    try {
      const sentinel = await nav.wakeLock.request('screen');
      if (activeCallStateRef.current === null && activeCallTypeRef.current === null) {
        try {
          void sentinel.release().catch(() => {});
        } catch {
          // Ignore
        }
        return;
      }
      wakeLockRef.current = sentinel;
      const onRelease = () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
        }
      };
      sentinel.addEventListener?.('release', onRelease);
    } catch {
      // Ignore Wake Lock unsupported or visibility/battery-saver restrictions
    }
  }, []);

  const stopCallResources = useCallback(() => {
    callSessionTokenRef.current += 1;
    prewarmedTokenRef.current = -1;
    setLiveVideoCallPriority(false);
    releaseScreenWakeLock();
    if (callStatusHeartbeatRef.current !== null) {
      window.clearInterval(callStatusHeartbeatRef.current);
      callStatusHeartbeatRef.current = null;
    }
    if (videoFrameCleanupRef.current) {
      videoFrameCleanupRef.current();
      videoFrameCleanupRef.current = null;
    }
    stopRingtone();
    if (phaseTimeoutRef.current !== null) {
      window.clearTimeout(phaseTimeoutRef.current);
      phaseTimeoutRef.current = null;
    }
    if (callTickIntervalRef.current !== null) {
      window.clearInterval(callTickIntervalRef.current);
      callTickIntervalRef.current = null;
    }
    stopLocalCameraStream();
    if (remoteVideoRef.current) {
      remoteVideoRef.current.pause();
      if (remoteVideoRef.current.currentTime > 0) {
        remoteVideoRef.current.currentTime = 0;
      }
    }
    isLocalCameraOffRef.current = false;
    cameraFacingModeRef.current = 'user';
    setIsLocalCameraOff(false);
    setCameraFacingMode('user');
    setIsSwitchingCamera(false);
    setIsRemoteVideoFrameReady(false);
  }, [releaseScreenWakeLock, stopLocalCameraStream, stopRingtone]);

  const openLocalCameraStream = useCallback(
    async (
      facingMode: 'user' | 'environment',
      callToken: number,
      options?: {strictFacing?: boolean; deviceId?: string},
    ): Promise<boolean> => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setHasLocalCamera(false);
        return false;
      }

      // Stop active tracks before acquiring another camera sensor on mobile browsers
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => track.stop());
        localStreamRef.current = null;
      }
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = null;
      }

      const camOpToken = ++cameraOpTokenRef.current;

      const constraints: MediaTrackConstraints = options?.deviceId
        ? {deviceId: {exact: options.deviceId}}
        : options?.strictFacing
          ? {facingMode: {exact: facingMode}}
          : {facingMode};

      let stream: MediaStream | null = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: constraints,
          audio: false,
        });
      } catch {
        stream = null;
      }

      if (!stream) {
        if (
          callSessionTokenRef.current === callToken &&
          cameraOpTokenRef.current === camOpToken &&
          !options?.strictFacing
        ) {
          setHasLocalCamera(false);
        }
        return false;
      }

      if (
        callSessionTokenRef.current !== callToken ||
        cameraOpTokenRef.current !== camOpToken ||
        isLocalCameraOffRef.current
      ) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }

      const videoTrack = stream.getVideoTracks()[0];
      const detectedFacing = videoTrack?.getSettings?.().facingMode;
      const resolvedFacing: 'user' | 'environment' =
        detectedFacing === 'environment' || detectedFacing === 'user'
          ? detectedFacing
          : facingMode;

      cameraFacingModeRef.current = resolvedFacing;
      setCameraFacingMode(resolvedFacing);
      localStreamRef.current = stream;
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }
      setHasLocalCamera(true);
      return true;
    },
    [],
  );

  const handleToggleLocalCamera = useCallback(() => {
    if (activeCall !== 'video') return;
    if (isLocalCameraOffRef.current) {
      isLocalCameraOffRef.current = false;
      setIsLocalCameraOff(false);
      const token = callSessionTokenRef.current;
      void openLocalCameraStream(cameraFacingModeRef.current, token, {
        strictFacing: false,
      });
    } else {
      isLocalCameraOffRef.current = true;
      setIsLocalCameraOff(true);
      setIsSwitchingCamera(false);
      stopLocalCameraStream();
    }
  }, [activeCall, openLocalCameraStream, stopLocalCameraStream]);

  const handleSwitchLocalCamera = useCallback(async () => {
    if (
      activeCall !== 'video' ||
      isLocalCameraOffRef.current ||
      isSwitchingCamera
    ) {
      return;
    }

    const callToken = callSessionTokenRef.current;
    const prevMode = cameraFacingModeRef.current;
    const nextMode: 'user' | 'environment' =
      prevMode === 'user' ? 'environment' : 'user';
    const prevDeviceId = localStreamRef.current
      ?.getVideoTracks()[0]
      ?.getSettings?.().deviceId;

    setIsSwitchingCamera(true);
    try {
      const switchedByFacing = await openLocalCameraStream(
        nextMode,
        callToken,
        {strictFacing: true},
      );
      if (switchedByFacing || callSessionTokenRef.current !== callToken) {
        return;
      }

      // Fallback for WebViews/devices where facingMode exact isn't supported
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoInputs = devices.filter(
          (d) => d.kind === 'videoinput' && Boolean(d.deviceId),
        );
        if (videoInputs.length > 1) {
          const currentIndex = videoInputs.findIndex(
            (d) => d.deviceId === prevDeviceId,
          );
          const nextDevice =
            videoInputs[(currentIndex + 1) % videoInputs.length];
          const switchedById = await openLocalCameraStream(
            nextMode,
            callToken,
            {deviceId: nextDevice.deviceId},
          );
          if (switchedById || callSessionTokenRef.current !== callToken) {
            return;
          }
        }
      }

      // Restore previous camera cleanly on single-camera devices
      if (!isLocalCameraOffRef.current && callSessionTokenRef.current === callToken) {
        await openLocalCameraStream(prevMode, callToken, {strictFacing: false});
      }
    } finally {
      if (callSessionTokenRef.current === callToken) {
        setIsSwitchingCamera(false);
      }
    }
  }, [activeCall, isSwitchingCamera, openLocalCameraStream]);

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
      setIsRemoteVideoFrameReady(false);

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

        void service.updateCustomerActiveCallStatus({active: false});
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

      void service.updateCustomerActiveCallStatus({active: false});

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

  // Background prefetch call videos as soon as config or approved custom call arrives
  useEffect(() => {
    const idsToPrefetch: string[] = [];
    if (welcomeCallConfig.enabled && welcomeCallConfig.videoId) {
      idsToPrefetch.push(welcomeCallConfig.videoId);
    }
    if (hasApprovedCustomCall && conversation?.customCallVideoId) {
      idsToPrefetch.push(conversation.customCallVideoId);
    }
    for (const vid of idsToPrefetch) {
      void prefetchVideoForInstantPlayback(vid).then((blobUrl) => {
        if (blobUrl) {
          prefetchedVideoUrlsRef.current[vid] = blobUrl;
        }
      });
    }
  }, [
    welcomeCallConfig.enabled,
    welcomeCallConfig.videoId,
    hasApprovedCustomCall,
    conversation?.customCallVideoId,
  ]);

  // Trigger eager buffering as soon as remoteVideoUrl is bound during ringing
  useEffect(() => {
    if (activeCall !== 'video' || !remoteVideoUrl) return;
    const el = remoteVideoRef.current;
    if (!el) return;
    if (el.readyState === 0) {
      el.load();
    }
  }, [activeCall, remoteVideoUrl]);

  // Bind local camera stream whenever video element mounts
  useEffect(() => {
    if (localVideoRef.current && localStreamRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
    }
  }, [activeCall, hasLocalCamera]);

  const prewarmRemoteVideoDecoder = useCallback(
    (el: HTMLVideoElement | null) => {
      if (!el || callPhaseRef.current !== 'ringing') return;
      const token = callSessionTokenRef.current;
      if (prewarmedTokenRef.current === token) return;
      if (!el.getAttribute('src') || el.readyState < 2) return;

      prewarmedTokenRef.current = token;
      el.muted = true;
      el.playsInline = true;
      void el
        .play()
        .then(() => {
          if (
            callSessionTokenRef.current === token &&
            callPhaseRef.current === 'ringing'
          ) {
            el.pause();
            if (el.currentTime > 0.05) {
              el.currentTime = 0;
            }
          }
        })
        .catch(() => {
          // Ignore autoplay restrictions during silent prewarm
        });
    },
    [],
  );

  const armRealPaintedFrameGate = useCallback(
    (el: HTMLVideoElement, token: number) => {
      if (videoFrameCleanupRef.current) {
        videoFrameCleanupRef.current();
        videoFrameCleanupRef.current = null;
      }

      const tryMarkPainted = (): boolean => {
        if (
          callSessionTokenRef.current !== token ||
          callPhaseRef.current !== 'connected'
        ) {
          return false;
        }
        if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
          setIsRemoteVideoFrameReady(true);
          cleanup();
          return true;
        }
        return false;
      };

      type VideoWithRVFC = HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
        cancelVideoFrameCallback?: (handle: number) => void;
      };

      const vEl = el as VideoWithRVFC;
      let rvfcHandle: number | null = null;

      const onFrameSignal = () => {
        if (el.readyState >= 2 && el.videoWidth > 0 && el.currentTime > 0) {
          void tryMarkPainted();
        }
      };

      const onReadyFallback = () => {
        if (el.readyState >= 3 && el.videoWidth > 0 && !el.paused) {
          void tryMarkPainted();
        }
      };

      const cleanup = () => {
        if (
          rvfcHandle !== null &&
          typeof vEl.cancelVideoFrameCallback === 'function'
        ) {
          try {
            vEl.cancelVideoFrameCallback(rvfcHandle);
          } catch {
            // Ignore cleanup failure
          }
          rvfcHandle = null;
        }
        el.removeEventListener('timeupdate', onFrameSignal);
        el.removeEventListener('canplaythrough', onReadyFallback);
        el.removeEventListener('playing', onReadyFallback);
      };

      videoFrameCleanupRef.current = cleanup;

      if (typeof vEl.requestVideoFrameCallback === 'function') {
        rvfcHandle = vEl.requestVideoFrameCallback(() => {
          rvfcHandle = null;
          if (!tryMarkPainted()) {
            // Re-arm once if first callback fired before dimensions/phase settled
            if (
              callSessionTokenRef.current === token &&
              typeof vEl.requestVideoFrameCallback === 'function'
            ) {
              rvfcHandle = vEl.requestVideoFrameCallback(() => {
                rvfcHandle = null;
                void tryMarkPainted();
              });
            }
          }
        });
      }

      el.addEventListener('timeupdate', onFrameSignal);
      el.addEventListener('canplaythrough', onReadyFallback);
      el.addEventListener('playing', onReadyFallback);
    },
    [],
  );

  const waitForFirstVideoFrame = useCallback(
    (token: number, maxWaitMs = 15000): Promise<void> => {
      return new Promise((resolve) => {
        const el = remoteVideoRef.current;
        if (
          !el ||
          !el.getAttribute('src') ||
          (el.readyState >= 2 && el.videoWidth > 0)
        ) {
          resolve();
          return;
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          el.removeEventListener('loadeddata', checkReady);
          el.removeEventListener('canplay', checkReady);
          el.removeEventListener('canplaythrough', checkReady);
          el.removeEventListener('error', finish);
          window.clearTimeout(timeoutId);
          resolve();
        };
        const checkReady = () => {
          if (el.readyState >= 2 && el.videoWidth > 0) {
            finish();
          }
        };
        const timeoutId = window.setTimeout(() => {
          finish();
        }, maxWaitMs);

        el.addEventListener('loadeddata', checkReady);
        el.addEventListener('canplay', checkReady);
        el.addEventListener('canplaythrough', checkReady);
        el.addEventListener('error', finish);

        if (callSessionTokenRef.current !== token) {
          finish();
        }
      });
    },
    [],
  );

  const scheduleConnectedVideoTransition = useCallback(
    (options: {
      token: number;
      ringMs: number;
      maxCallSec: number;
      hasVideoSource: boolean;
      onConnected: () => void;
      onMaxDuration: () => void;
    }) => {
      const {
        token,
        ringMs,
        maxCallSec,
        hasVideoSource,
        onConnected,
        onMaxDuration,
      } = options;

      phaseTimeoutRef.current = window.setTimeout(() => {
        if (callSessionTokenRef.current !== token) return;

        void (async () => {
          stopRingtone();
          const remoteEl = remoteVideoRef.current;

          if (
            hasVideoSource &&
            remoteEl &&
            remoteEl.getAttribute('src') &&
            (remoteEl.readyState < 2 || remoteEl.videoWidth === 0)
          ) {
            setCallPhase('connecting');
            callPhaseRef.current = 'connecting';
            await waitForFirstVideoFrame(token, 15000);
            if (callSessionTokenRef.current !== token) return;
          }

          onConnected();
          connectedAtMsRef.current = Date.now();
          setCallPhase('connected');
          callPhaseRef.current = 'connected';
          setCallElapsedSec(0);

          const activeRemoteEl = remoteVideoRef.current;
          if (activeRemoteEl && activeRemoteEl.getAttribute('src')) {
            if (activeRemoteEl.currentTime > 0.15) {
              activeRemoteEl.currentTime = 0;
            }
            armRealPaintedFrameGate(activeRemoteEl, token);
            activeRemoteEl.muted = !isSpeakerOnRef.current;
            try {
              await activeRemoteEl.play();
            } catch {
              activeRemoteEl.muted = true;
              setIsSpeakerOn(false);
              isSpeakerOnRef.current = false;
              try {
                await activeRemoteEl.play();
              } catch {
                // Keep avatar visible if playback cannot start
              }
            }
          }

          if (callSessionTokenRef.current !== token) return;
          const startTime = Date.now();
          callTickIntervalRef.current = window.setInterval(() => {
            if (callSessionTokenRef.current !== token) return;
            const elapsed = Math.floor((Date.now() - startTime) / 1000);
            if (elapsed >= maxCallSec) {
              onMaxDuration();
              return;
            }
            setCallElapsedSec(elapsed);
          }, 250);
        })();
      }, ringMs);
    },
    [armRealPaintedFrameGate, stopRingtone, waitForFirstVideoFrame],
  );

  const startVideoCall = useCallback(async () => {
    if (activeCall || isBlocked) return;

    stopCallResources();
    setLiveVideoCallPriority(true);
    followUpSentRef.current = false;
    const token = callSessionTokenRef.current;
    activeCallTypeRef.current = 'video';
    void acquireScreenWakeLock();

    setIsMuted(false);
    setIsSpeakerOn(true);
    isSpeakerOnRef.current = true;
    setSwappedView(false);
    setCallElapsedSec(0);
    setIsRemoteVideoFrameReady(false);

    const service = getMessagingService();
    const customCall = await service.getActiveCustomCall();
    if (callSessionTokenRef.current !== token) return;

    const startLocalCameraPreview = () => {
      void openLocalCameraStream('user', token, {strictFacing: false});
    };

    if (customCall) {
      activeCallModeRef.current = 'custom';
      activeCallTypeRef.current = 'video';
      connectedAtMsRef.current = null;
      const immediateUrl =
        customCall.videoUrl ||
        prefetchedVideoUrlsRef.current[customCall.videoId] ||
        '';
      setRemoteVideoUrl(immediateUrl);
      setActiveCall('video');
      setCallPhase('ringing');
      callPhaseRef.current = 'ringing';
      startRingtone();
      startLocalCameraPreview();

      if (!immediateUrl && customCall.videoId) {
        void resolveVideoUrlFast(customCall.videoId, {
          prefetchInBackground: false,
        }).then((resolved) => {
          if (callSessionTokenRef.current === token && resolved) {
            setRemoteVideoUrl(resolved);
          }
        });
      }

      const ringMs = Math.max(1, welcomeCallConfig.ringDurationSec || 5) * 1000;
      const maxCallSec = Math.max(1, Math.round(customCall.durationMin)) * 60;

      scheduleConnectedVideoTransition({
        token,
        ringMs,
        maxCallSec,
        hasVideoSource: Boolean(immediateUrl || customCall.videoId),
        onConnected: () => {
          void service.markCustomCallUsed();
          void service.markWelcomeCallUsed();
        },
        onMaxDuration: () => finishAndCloseCall(undefined),
      });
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

    const alreadyUsed = await service.hasUsedWelcomeCall();
    if (callSessionTokenRef.current !== token) return;

    if (alreadyUsed) {
      activeCallModeRef.current = 'repeat';
      activeCallTypeRef.current = 'video';
      connectedAtMsRef.current = null;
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

    let effectiveCallConfig = welcomeCallConfig;
    const cachedImmediateUrl =
      effectiveCallConfig.enabled && effectiveCallConfig.videoId
        ? effectiveCallConfig.videoUrl ||
          prefetchedVideoUrlsRef.current[effectiveCallConfig.videoId] ||
          ''
        : '';

    const hasWelcomeVideo =
      effectiveCallConfig.enabled &&
      Boolean(effectiveCallConfig.videoId || effectiveCallConfig.videoUrl);

    activeCallModeRef.current = 'welcome';
    activeCallTypeRef.current = 'video';
    connectedAtMsRef.current = null;
    setRemoteVideoUrl(cachedImmediateUrl);
    setActiveCall('video');
    setCallPhase('ringing');
    callPhaseRef.current = 'ringing';
    startRingtone();
    startLocalCameraPreview();

    if (effectiveCallConfig.enabled && effectiveCallConfig.videoId && !cachedImmediateUrl) {
      void resolveVideoUrlFast(effectiveCallConfig.videoId, {
        prefetchInBackground: false,
      }).then((resolved) => {
        if (callSessionTokenRef.current === token && resolved) {
          setRemoteVideoUrl(resolved);
        }
      });
    }

    // Also pull latest call settings in parallel during ringtone in case Admin updated moments ago
    void service
      .getWelcomeCallConfig()
      .then((freshCfg) => {
        if (callSessionTokenRef.current !== token) return;
        if (
          freshCfg.enabled !== effectiveCallConfig.enabled ||
          freshCfg.videoId !== effectiveCallConfig.videoId
        ) {
          effectiveCallConfig = freshCfg;
          if (!freshCfg.enabled || !freshCfg.videoId) {
            setRemoteVideoUrl('');
          } else if (freshCfg.videoUrl) {
            setRemoteVideoUrl(freshCfg.videoUrl);
          }
        }
      })
      .catch(() => {});

    const ringMs = Math.max(1, effectiveCallConfig.ringDurationSec || 5) * 1000;
    const maxCallSec = Math.max(5, effectiveCallConfig.callDurationSec || 30);

    scheduleConnectedVideoTransition({
      token,
      ringMs,
      maxCallSec,
      hasVideoSource: hasWelcomeVideo,
      onConnected: () => {
        if (
          effectiveCallConfig.enabled &&
          Boolean(effectiveCallConfig.videoId || effectiveCallConfig.videoUrl)
        ) {
          void service.markWelcomeCallUsed();
        }
      },
      onMaxDuration: () =>
        finishAndCloseCall(
          effectiveCallConfig.enabled &&
            Boolean(effectiveCallConfig.videoId || effectiveCallConfig.videoUrl)
            ? 'afterCall'
            : undefined,
        ),
    });
  }, [
    activeCall,
    conversation,
    finishAndCloseCall,
    openLocalCameraStream,
    scheduleConnectedVideoTransition,
    startRingtone,
    stopCallResources,
    welcomeCallConfig,
  ]);

  const startAudioCall = useCallback(async () => {
    if (activeCall || isBlocked) return;
    stopCallResources();
    followUpSentRef.current = false;
    const token = callSessionTokenRef.current;
    activeCallTypeRef.current = 'audio';
    void acquireScreenWakeLock();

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

  // Immediately end any active call if admin blocks the customer
  useEffect(() => {
    if (!isBlocked || !activeCall) return;
    activeCallTypeRef.current = null;
    connectedAtMsRef.current = null;
    stopCallResources();
    setActiveCall(null);
    setCallPhase('ringing');
    setCallElapsedSec(0);
    setSwappedView(false);
    setRemoteVideoUrl('');
    setIsRemoteVideoFrameReady(false);
  }, [isBlocked, activeCall, stopCallResources]);

  // Keep phone screen awake during any active audio/video call & re-acquire on visibility return
  useEffect(() => {
    if (!activeCall) {
      releaseScreenWakeLock();
      return;
    }

    void acquireScreenWakeLock();

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && activeCallStateRef.current) {
        void acquireScreenWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      releaseScreenWakeLock();
    };
  }, [activeCall, acquireScreenWakeLock, releaseScreenWakeLock]);

  // Sync live active call status & elapsed phase heartbeat with server so Admin sees caller & live duration
  useEffect(() => {
    if (
      !activeCall ||
      (callPhase !== 'ringing' &&
        callPhase !== 'connecting' &&
        callPhase !== 'connected')
    ) {
      if (callStatusHeartbeatRef.current !== null) {
        window.clearInterval(callStatusHeartbeatRef.current);
        callStatusHeartbeatRef.current = null;
      }
      return;
    }

    const service = getMessagingService();
    const reportStatus = () => {
      void service.updateCustomerActiveCallStatus({
        active: true,
        callType: activeCall,
        phase: callPhase,
      });
    };

    reportStatus();
    const timer = window.setInterval(reportStatus, 4000);
    callStatusHeartbeatRef.current = timer;

    const handlePageExit = () => {
      service.signalCallEndedBeacon();
    };
    window.addEventListener('pagehide', handlePageExit);
    window.addEventListener('beforeunload', handlePageExit);

    return () => {
      window.clearInterval(timer);
      if (callStatusHeartbeatRef.current === timer) {
        callStatusHeartbeatRef.current = null;
      }
      window.removeEventListener('pagehide', handlePageExit);
      window.removeEventListener('beforeunload', handlePageExit);
    };
  }, [activeCall, callPhase]);

  useEffect(() => {
    return () => {
      if (activeCallStateRef.current || activeCallTypeRef.current) {
        getMessagingService().signalCallEndedBeacon();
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

  const showLiveVideoLayout =
    activeCall === 'video' &&
    (callPhase === 'ringing' ||
      callPhase === 'connecting' ||
      callPhase === 'connected');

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

              <span
                aria-label={isOnline ? 'Online status' : 'Offline status'}
                className={`absolute bottom-0 right-0 z-10 w-3 h-3 rounded-full ring-2 ring-[#11141B] pointer-events-none ${
                  isOnline ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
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
                aria-label={
                  isApkDownload
                    ? 'Download Android App (.apk)'
                    : 'Install app to home screen'
                }
                title={
                  isApkDownload
                    ? 'Download Android App (.apk)'
                    : 'Add to Home Screen'
                }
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
              disabled={isBlocked}
              onClick={() => void startVideoCall()}
              aria-label={
                isBlocked
                  ? 'Video call disabled'
                  : isVideoCallReady
                    ? 'Video call available'
                    : 'Video call'
              }
              title={
                isBlocked
                  ? 'Calling is disabled'
                  : isVideoCallReady
                    ? 'Video call is now available'
                    : 'Video call'
              }
              className={`relative min-h-[44px] min-w-[42px] sm:min-w-[44px] flex items-center justify-center rounded-full active:scale-[0.95] disabled:opacity-40 disabled:pointer-events-none transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70 ${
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
              disabled={isBlocked}
              onClick={() => void startAudioCall()}
              aria-label={isBlocked ? 'Audio call disabled' : 'Audio call'}
              title={isBlocked ? 'Calling is disabled' : 'Audio call'}
              className="min-h-[44px] min-w-[42px] sm:min-w-[44px] flex items-center justify-center rounded-full text-[#E5E7EB] hover:text-white hover:bg-white/[0.08] active:scale-[0.95] disabled:opacity-40 disabled:pointer-events-none transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70"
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
                      onLoadedData={(e) => {
                        prewarmRemoteVideoDecoder(e.currentTarget);
                      }}
                      onCanPlay={(e) => {
                        prewarmRemoteVideoDecoder(e.currentTarget);
                      }}
                      className={`w-full h-full object-cover transition-opacity duration-150 ${
                        callPhase === 'connected' && isRemoteVideoFrameReady
                          ? 'opacity-100'
                          : 'opacity-0'
                      }`}
                    />
                  ) : null}

                  {/* Ringing / Connecting Avatar backdrop until first video frame renders */}
                  {(callPhase !== 'connected' ||
                    !remoteVideoUrl ||
                    !isRemoteVideoFrameReady) && (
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
                    className={`w-full h-full object-cover ${
                      cameraFacingMode === 'user' ? '-scale-x-100' : ''
                    } ${hasLocalCamera && !isLocalCameraOff ? 'opacity-100' : 'opacity-0'}`}
                  />

                  {(!hasLocalCamera || isLocalCameraOff) && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[#161B24] text-[#9CA3AF]">
                      {isLocalCameraOff ? (
                        <>
                          <VideoOff
                            className={
                              swappedView
                                ? 'w-10 h-10 stroke-[1.5]'
                                : 'w-7 h-7 stroke-[1.5]'
                            }
                          />
                          <span
                            className={
                              swappedView ? 'text-xs font-medium' : 'text-[11px]'
                            }
                          >
                            Camera off
                          </span>
                        </>
                      ) : (
                        <>
                          <User
                            className={
                              swappedView
                                ? 'w-10 h-10 stroke-[1.5]'
                                : 'w-8 h-8 stroke-[1.5]'
                            }
                          />
                          <span
                            className={
                              swappedView ? 'text-xs font-medium' : 'text-[11px]'
                            }
                          >
                            You
                          </span>
                        </>
                      )}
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
                        : callPhase === 'connecting'
                          ? 'Connecting...'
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
            <div className="relative z-10 px-4 sm:px-6 pb-[calc(2.25rem+env(safe-area-inset-bottom))] flex justify-center">
              <div
                className={`w-full rounded-3xl bg-[#161B24]/90 backdrop-blur-md border border-white/[0.1] flex items-center justify-around shadow-2xl ${
                  showLiveVideoLayout
                    ? 'max-w-sm px-3 sm:px-5 py-3.5 sm:py-4'
                    : 'max-w-xs px-6 py-4'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setIsSpeakerOn((prev) => !prev)}
                  aria-label={
                    isSpeakerOn ? 'Turn speaker off' : 'Turn speaker on'
                  }
                  className={`${
                    showLiveVideoLayout ? 'w-11 h-11 sm:w-12 sm:h-12' : 'w-12 h-12'
                  } rounded-full flex items-center justify-center transition-colors ${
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

                {showLiveVideoLayout && (
                  <>
                    <button
                      type="button"
                      onClick={handleToggleLocalCamera}
                      aria-label={
                        isLocalCameraOff ? 'Turn camera on' : 'Turn camera off'
                      }
                      title={
                        isLocalCameraOff ? 'Turn camera on' : 'Turn camera off'
                      }
                      className={`w-11 h-11 sm:w-12 sm:h-12 rounded-full flex items-center justify-center transition-colors ${
                        isLocalCameraOff
                          ? 'bg-white text-[#0B0D11]'
                          : 'bg-white/[0.1] text-[#F3F5F8] hover:bg-white/[0.16]'
                      }`}
                    >
                      {isLocalCameraOff ? (
                        <VideoOff className="w-5 h-5" />
                      ) : (
                        <Video className="w-5 h-5" />
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={isLocalCameraOff || isSwitchingCamera}
                      onClick={() => void handleSwitchLocalCamera()}
                      aria-label="Switch camera"
                      title="Switch camera (Front / Back)"
                      className="w-11 h-11 sm:w-12 sm:h-12 rounded-full flex items-center justify-center bg-white/[0.1] text-[#F3F5F8] hover:bg-white/[0.16] active:scale-95 disabled:opacity-40 disabled:pointer-events-none transition-all"
                    >
                      <SwitchCamera
                        className={`w-5 h-5 ${
                          isSwitchingCamera ? 'animate-pulse' : ''
                        }`}
                      />
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => setIsMuted((prev) => !prev)}
                  aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                  className={`${
                    showLiveVideoLayout ? 'w-11 h-11 sm:w-12 sm:h-12' : 'w-12 h-12'
                  } rounded-full flex items-center justify-center transition-colors ${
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
                  className={`${
                    showLiveVideoLayout ? 'w-11 h-11 sm:w-12 sm:h-12' : 'w-12 h-12'
                  } rounded-full bg-rose-600 hover:bg-rose-500 active:scale-95 text-white flex items-center justify-center transition-all shadow-lg shadow-rose-900/40`}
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
