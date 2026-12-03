/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {useEffect, useState} from 'react';
import {AnimatePresence, MotionConfig} from 'motion/react';
import {AdminPage} from './components/AdminPage';
import {ChatHeader} from './components/ChatHeader';
import {InstallPromptPopup} from './components/InstallPromptPopup';
import {LiveNotificationBanner} from './components/LiveNotificationBanner';
import {MessageInput} from './components/MessageInput';
import {MessageList} from './components/MessageList';
import {OfflineBanner} from './components/OfflineBanner';
import {performFullSystemRefresh} from './config/firebase';
import {useChat} from './hooks/useChat';
import {useLiveNotifications} from './hooks/useLiveNotifications';
import {useOnlineStatus} from './hooks/useOnlineStatus';
import {usePWAInstall} from './hooks/usePWAInstall';
import {getMessagingService} from './services/messagingService';
import type {BrandProfile, WelcomeCallConfig} from './types/chat';
import {
  applyDynamicPwaBranding,
  resolveEffectiveAppName,
} from './utils/pwaBranding';
import {
  resolveSiteNotificationImage,
  resolveSiteNotificationTitle,
} from './utils/liveNotifications';

function isAdminRouteUrl(): boolean {
  if (typeof window === 'undefined') return false;
  const normalizedPath = window.location.pathname
    .replace(/\/+$/, '')
    .toLowerCase();
  const normalizedHash = window.location.hash
    .replace(/^#/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  const hostname = window.location.hostname.toLowerCase();
  return (
    normalizedPath === '/admin' ||
    normalizedHash === '/admin' ||
    normalizedHash === 'admin' ||
    hostname.startsWith('admin.')
  );
}

export default function App() {
  const {
    messages,
    conversation,
    isLoading,
    isSending,
    isRemoteTyping,
    sendMessage,
    submitCode,
  } = useChat();
  const isOnline = useOnlineStatus();
  const {
    isInstalled,
    platform,
    isPopupOpen,
    showInstructions,
    dismissPopup,
    triggerInstall,
    requestInstall,
  } = usePWAInstall();
  const [isAdminOpen, setIsAdminOpen] = useState<boolean>(() =>
    isAdminRouteUrl(),
  );
  const [brandProfile, setBrandProfile] = useState<BrandProfile>({
    displayName: '',
    appName: '',
    logoDataUrl: '',
    appIconDataUrl: '',
  });
  const [welcomeCallConfig, setWelcomeCallConfig] = useState<WelcomeCallConfig>(
    {
      enabled: true,
      videoId: '',
      videoFileName: '',
      videoMimeType: 'video/mp4',
      videoDurationSec: 0,
      callDurationSec: 30,
      ringDurationSec: 5,
    },
  );

  useEffect(() => {
    const service = getMessagingService();
    const unsubBrand = service.subscribeBrandProfile((profile) => {
      setBrandProfile(profile);
      void applyDynamicPwaBranding(profile);
    });
    const unsubCall = service.subscribeWelcomeCallConfig((config) => {
      setWelcomeCallConfig(config);
    });
    return () => {
      unsubBrand();
      unsubCall();
    };
  }, []);

  useEffect(() => {
    const syncRoute = () => {
      setIsAdminOpen(isAdminRouteUrl());
    };
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('hashchange', syncRoute);
    return () => {
      window.removeEventListener('popstate', syncRoute);
      window.removeEventListener('hashchange', syncRoute);
    };
  }, []);

  const handleCloseAdmin = () => {
    setIsAdminOpen(false);
    if (typeof window !== 'undefined') {
      const normalizedPath = window.location.pathname
        .replace(/\/+$/, '')
        .toLowerCase();
      const normalizedHash = window.location.hash
        .replace(/^#/, '')
        .replace(/\/+$/, '')
        .toLowerCase();
      if (
        normalizedPath === '/admin' ||
        normalizedHash === '/admin' ||
        normalizedHash === 'admin'
      ) {
        try {
          window.history.pushState(null, '', '/');
        } catch {
          // Ignore history push errors
        }
      }
    }
  };

  const {
    showPermissionDialog,
    activeToast,
    dismissToast,
    allowNotificationsFromPrompt,
    dismissPermissionDialog,
  } = useLiveNotifications({
    messages,
    isLoading,
    brandProfile,
    isAdminOpen,
  });

  const effectiveAppName = resolveEffectiveAppName(brandProfile);
  const siteNotificationImage = resolveSiteNotificationImage(brandProfile);
  const siteNotificationTitle = resolveSiteNotificationTitle(brandProfile);

  const handleNotificationToastClick = () => {
    dismissToast();
    const logEl = document.querySelector('[role="log"]');
    if (logEl) {
      logEl.scrollTo({top: logEl.scrollHeight, behavior: 'smooth'});
    }
  };

  return (
    <MotionConfig reducedMotion="user">
      <div className="h-[100dvh] w-full bg-[#080A0D] text-[#F3F5F8] flex justify-center overflow-hidden">
        <main className="w-full max-w-4xl h-full bg-[#0B0D11] md:border-x md:border-white/[0.07] flex flex-col relative">
          <ChatHeader
            isOnline={isOnline}
            brandProfile={brandProfile}
            welcomeCallConfig={welcomeCallConfig}
            conversation={conversation}
            canInstall={!isInstalled}
            onInstallApp={() => void requestInstall()}
            onRefreshSystem={performFullSystemRefresh}
          />

          <OfflineBanner isOnline={isOnline} />

          <LiveNotificationBanner
            toast={activeToast}
            showPermissionDialog={showPermissionDialog}
            siteImageUrl={siteNotificationImage}
            siteName={siteNotificationTitle}
            onDismissToast={dismissToast}
            onClickToast={handleNotificationToastClick}
            onAllowNotifications={() => void allowNotificationsFromPrompt()}
            onDismissPermissionDialog={dismissPermissionDialog}
          />

          <MessageList
            messages={messages}
            isLoading={isLoading}
            isRemoteTyping={isRemoteTyping}
            submittedCode={conversation?.submittedCode}
            codeStatus={conversation?.codeStatus}
            onSubmitCode={submitCode}
          />

          <MessageInput onSend={sendMessage} isSending={isSending} />

          <InstallPromptPopup
            isOpen={isPopupOpen && !isAdminOpen && !showPermissionDialog}
            showInstructions={showInstructions}
            platform={platform}
            appIconUrl={brandProfile.appIconDataUrl}
            appName={effectiveAppName}
            onDismiss={dismissPopup}
            onAddToHome={triggerInstall}
          />
        </main>

        <AnimatePresence>
          {isAdminOpen && (
            <AdminPage
              isOnline={isOnline}
              isInstalled={isInstalled}
              brandProfile={brandProfile}
              onClose={handleCloseAdmin}
            />
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}
