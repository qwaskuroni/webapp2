import {useCallback, useEffect, useState} from 'react';
import {getMessagingService} from '../services/messagingService';
import type {PwaInstallPlatform} from '../types/chat';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{outcome: 'accepted' | 'dismissed'; platform: string}>;
}

export type BrowserPlatform = PwaInstallPlatform;

const DISMISS_STORAGE_KEY = 'pwa_install_dismissed_v1';

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & {standalone?: boolean};
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    nav.standalone === true
  );
}

function detectPlatform(): BrowserPlatform {
  if (typeof window === 'undefined') return 'other';
  const ua = window.navigator.userAgent.toLowerCase();
  const isIOS =
    /iphone|ipad|ipod/.test(ua) ||
    (window.navigator.platform === 'MacIntel' &&
      window.navigator.maxTouchPoints > 1);

  if (isIOS) {
    const isSafari =
      /safari/.test(ua) && !/crios|fxios|edgios|opios/.test(ua);
    return isSafari ? 'ios-safari' : 'ios-other';
  }

  if (/android/.test(ua)) {
    return 'android-chrome';
  }

  return 'other';
}

function wasPreviouslyDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function persistDismissal(): void {
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, 'true');
  } catch {
    // Ignore storage errors cleanly
  }
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(detectStandalone);
  const [platform] = useState<BrowserPlatform>(detectPlatform);
  const [isPopupOpen, setIsPopupOpen] = useState<boolean>(false);
  const [showInstructions, setShowInstructions] = useState<boolean>(false);

  // Record standalone launch on mount (catches iOS Safari A2HS + Android WebAPK launches)
  useEffect(() => {
    if (isInstalled) {
      void getMessagingService().recordPwaInstall(
        platform,
        'standalone-launch',
      );
    }
  }, [isInstalled, platform]);

  useEffect(() => {
    const mediaQuery = window.matchMedia('(display-mode: standalone)');
    const handleDisplayModeChange = () => {
      const standalone = detectStandalone();
      setIsInstalled(standalone);
      if (standalone) {
        setIsPopupOpen(false);
        void getMessagingService().recordPwaInstall(
          platform,
          'standalone-launch',
        );
      }
    };

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      setIsPopupOpen(false);
      setShowInstructions(false);
      void getMessagingService().recordPwaInstall(platform, 'appinstalled');
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    mediaQuery.addEventListener('change', handleDisplayModeChange);

    return () => {
      window.removeEventListener(
        'beforeinstallprompt',
        handleBeforeInstallPrompt,
      );
      window.removeEventListener('appinstalled', handleAppInstalled);
      mediaQuery.removeEventListener('change', handleDisplayModeChange);
    };
  }, [platform]);

  // Show the non-blocking install invitation once unless already installed or dismissed
  useEffect(() => {
    if (isInstalled || wasPreviouslyDismissed()) {
      return;
    }

    const timer = window.setTimeout(() => {
      if (!detectStandalone() && !wasPreviouslyDismissed()) {
        setIsPopupOpen(true);
      }
    }, 2000);

    return () => window.clearTimeout(timer);
  }, [isInstalled]);

  const dismissPopup = useCallback(() => {
    persistDismissal();
    setIsPopupOpen(false);
    setShowInstructions(false);
  }, []);

  const openPopup = useCallback(() => {
    if (isInstalled) return;
    setShowInstructions(false);
    setIsPopupOpen(true);
  }, [isInstalled]);

  const triggerInstall = useCallback(async () => {
    if (deferredPrompt) {
      try {
        await deferredPrompt.prompt();
        const {outcome} = await deferredPrompt.userChoice;
        setDeferredPrompt(null);
        if (outcome === 'accepted') {
          setIsPopupOpen(false);
          setShowInstructions(false);
          void getMessagingService().recordPwaInstall(platform, 'appinstalled');
        } else {
          persistDismissal();
          setIsPopupOpen(false);
        }
      } catch {
        setShowInstructions(true);
      }
      return;
    }

    // Native install prompt not available: show relevant browser instructions
    setShowInstructions(true);
  }, [deferredPrompt, platform]);

  const requestInstall = useCallback(async () => {
    if (isInstalled) return;
    if (deferredPrompt) {
      await triggerInstall();
      return;
    }
    setShowInstructions(true);
    setIsPopupOpen(true);
  }, [deferredPrompt, isInstalled, triggerInstall]);

  return {
    isInstalled,
    hasNativePrompt: deferredPrompt !== null,
    platform,
    isPopupOpen,
    showInstructions,
    openPopup,
    dismissPopup,
    triggerInstall,
    requestInstall,
  };
}
