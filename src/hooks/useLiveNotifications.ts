import {useCallback, useEffect, useRef, useState} from 'react';
import type {BrandProfile, ChatMessage} from '../types/chat';
import {
  formatNotificationBody,
  getNotificationPermissionState,
  isInIframeContext,
  logNotificationDiagnosticsOnLoad,
  playIncomingNotificationSound,
  requestNotificationPermission,
  resolveSiteNotificationImage,
  resolveSiteNotificationTitle,
  showSystemReplyNotification,
  unlockNotificationAudio,
  type NotificationPermissionState,
} from '../utils/liveNotifications';
import {resolveEffectiveAppName} from '../utils/pwaBranding';

export interface LiveNotificationToast {
  id: string;
  title: string;
  body: string;
  avatarUrl: string;
  previewImageUrl?: string;
  timestamp: number;
}

interface UseLiveNotificationsOptions {
  messages: ChatMessage[];
  isLoading: boolean;
  brandProfile: BrandProfile;
  isAdminOpen: boolean;
}

export function useLiveNotifications({
  messages,
  isLoading,
  brandProfile,
  isAdminOpen,
}: UseLiveNotificationsOptions) {
  const [permission, setPermission] = useState<NotificationPermissionState>(
    getNotificationPermissionState,
  );
  const [isPromptDismissed, setIsPromptDismissed] = useState<boolean>(false);
  const [isPermissionDialogOpen, setIsPermissionDialogOpen] =
    useState<boolean>(false);
  const [activeToast, setActiveToast] = useState<LiveNotificationToast | null>(
    null,
  );
  const [unreadTitleCount, setUnreadTitleCount] = useState<number>(0);

  const seenIdsRef = useRef<Set<string>>(new Set());
  const baselineCapturedRef = useRef<boolean>(false);
  const toastTimerRef = useRef<number | null>(null);
  const gesturePromptedRef = useRef<boolean>(false);
  const diagnosticsLoggedRef = useRef<boolean>(false);

  // Run environment diagnostics on load and surface gesture-ready prompt dialog when permission is 'default'
  useEffect(() => {
    if (isAdminOpen) return;

    const diag = diagnosticsLoggedRef.current
      ? null
      : logNotificationDiagnosticsOnLoad();
    diagnosticsLoggedRef.current = true;

    const currentPerm = diag?.permission ?? getNotificationPermissionState();
    setPermission(currentPerm);

    if (currentPerm === 'default' && !isPromptDismissed && !isInIframeContext()) {
      const timer = window.setTimeout(() => {
        if (getNotificationPermissionState() === 'default') {
          setIsPermissionDialogOpen(true);
        }
      }, 600);
      return () => window.clearTimeout(timer);
    }

    setIsPermissionDialogOpen(false);
    return undefined;
  }, [isAdminOpen, isPromptDismissed]);

  // Unlock Web Audio API & invoke permission request only inside verified user interaction
  useEffect(() => {
    if (isAdminOpen) return;

    const onUnlockAudio = () => {
      unlockNotificationAudio();
    };

    const onUserInteraction = (event: Event) => {
      unlockNotificationAudio();
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('[data-notif-dismiss="true"]')) {
        return;
      }
      if (
        !gesturePromptedRef.current &&
        getNotificationPermissionState() === 'default'
      ) {
        gesturePromptedRef.current = true;
        void requestNotificationPermission(`window-${event.type}`).then(
          (nextPerm) => {
            setPermission(nextPerm);
            if (nextPerm === 'granted' || nextPerm === 'denied') {
              setIsPermissionDialogOpen(false);
              setIsPromptDismissed(true);
              if (nextPerm === 'granted') {
                playIncomingNotificationSound();
              }
            }
          },
        );
      }
    };

    window.addEventListener('pointerdown', onUnlockAudio, {
      passive: true,
      capture: true,
    });
    window.addEventListener('touchstart', onUnlockAudio, {
      passive: true,
      capture: true,
    });
    window.addEventListener('click', onUserInteraction, {
      passive: true,
    });
    window.addEventListener('keydown', onUserInteraction, {
      passive: true,
    });

    return () => {
      window.removeEventListener('pointerdown', onUnlockAudio, {
        capture: true,
      });
      window.removeEventListener('touchstart', onUnlockAudio, {
        capture: true,
      });
      window.removeEventListener('click', onUserInteraction);
      window.removeEventListener('keydown', onUserInteraction);
    };
  }, [isAdminOpen]);

  // Clear unread tab count and sync permission state when returning to tab
  useEffect(() => {
    const syncOnFocus = () => {
      const nextPerm = getNotificationPermissionState();
      setPermission(nextPerm);
      if (nextPerm !== 'default') {
        setIsPermissionDialogOpen(false);
      }
      if (document.visibilityState === 'visible') {
        setUnreadTitleCount(0);
      }
    };
    window.addEventListener('focus', syncOnFocus);
    document.addEventListener('visibilitychange', syncOnFocus);
    return () => {
      window.removeEventListener('focus', syncOnFocus);
      document.removeEventListener('visibilitychange', syncOnFocus);
    };
  }, []);

  // Update document title with unread count when tab is inactive
  useEffect(() => {
    const appName = resolveEffectiveAppName(brandProfile);
    document.title =
      unreadTitleCount > 0 ? `(${unreadTitleCount}) ${appName}` : appName;
  }, [unreadTitleCount, brandProfile]);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setActiveToast(null);
  }, []);

  const allowNotificationsFromPrompt = useCallback(async () => {
    gesturePromptedRef.current = true;
    const nextPerm = await requestNotificationPermission('allow-button-click');
    setPermission(nextPerm);
    setIsPermissionDialogOpen(false);
    setIsPromptDismissed(true);
    if (nextPerm === 'granted') {
      playIncomingNotificationSound();
    }
  }, []);

  const dismissPermissionDialog = useCallback(() => {
    gesturePromptedRef.current = true;
    setIsPermissionDialogOpen(false);
    setIsPromptDismissed(true);
    console.info(
      '[LiveNotifications] User dismissed the notification permission card.',
    );
  }, []);

  // Detect newly arrived remote/welcome replies and fire live notification + sound
  useEffect(() => {
    if (isLoading) return;

    if (!baselineCapturedRef.current) {
      messages.forEach((m) => seenIdsRef.current.add(m.id));
      baselineCapturedRef.current = true;
      return;
    }

    const newlyArrivedRemote: ChatMessage[] = [];
    for (const msg of messages) {
      if (!seenIdsRef.current.has(msg.id)) {
        seenIdsRef.current.add(msg.id);
        if (
          msg.sender === 'remote' &&
          msg.messageKind !== 'callLog' &&
          Math.abs(Date.now() - msg.timestamp) < 90_000
        ) {
          newlyArrivedRemote.push(msg);
        }
      }
    }

    if (newlyArrivedRemote.length === 0) return;
    if (isAdminOpen) return;

    const latest = newlyArrivedRemote[newlyArrivedRemote.length - 1];
    const title = resolveSiteNotificationTitle(brandProfile);
    const body = formatNotificationBody(latest);
    const avatarUrl = resolveSiteNotificationImage(brandProfile);
    const previewImageUrl = latest.attachments?.find(
      (att) => att.kind === 'image' && Boolean(att.url),
    )?.url;

    // 1. Play WhatsApp/imo-style incoming message chime
    playIncomingNotificationSound();

    // 2. Show in-app heads-up notification banner with saved site image
    setActiveToast({
      id: latest.id,
      title,
      body,
      avatarUrl,
      previewImageUrl,
      timestamp: latest.timestamp,
    });

    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setActiveToast(null);
    }, 4500);

    // 3. Fire OS / PWA system notification (with saved site image) when permitted
    const isPageHidden =
      document.visibilityState !== 'visible' || !document.hasFocus();
    if (isPageHidden) {
      setUnreadTitleCount((prev) => prev + newlyArrivedRemote.length);
    }
    if (getNotificationPermissionState() === 'granted' && isPageHidden) {
      void showSystemReplyNotification(latest, brandProfile);
    }
  }, [messages, isLoading, isAdminOpen, brandProfile]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  return {
    permission,
    showPermissionDialog:
      isPermissionDialogOpen && permission === 'default' && !isAdminOpen,
    activeToast,
    dismissToast,
    allowNotificationsFromPrompt,
    dismissPermissionDialog,
  };
}
