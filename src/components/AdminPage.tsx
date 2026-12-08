import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Database,
  Download,
  FileAudio,
  Film,
  ImagePlus,
  KeyRound,
  LayoutDashboard,
  ListFilter,
  LogIn,
  LogOut,
  Menu,
  MessageSquare,
  MessagesSquare,
  Mic,
  Palette,
  Pencil,
  Phone,
  Play,
  Plus,
  RefreshCw,
  Search,
  SendHorizontal,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
  User as UserIcon,
  Video,
  X,
} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import {
  activeFirebaseConfig,
  auth,
  googleProvider,
} from '../config/firebase';
import {
  captureVideoThumbnail,
  compressAppIconPngForFirestore,
  compressLogoForFirestore,
  resolveFirestoreVideoUrl,
  uploadApkToHosting,
  uploadVideoToFirestore,
} from '../services/firebaseMedia';
import {
  probeAudioDuration,
  probeVideoDuration,
  saveAudioBlob,
  saveMediaBlob,
} from '../services/mediaStorage';
import {getMessagingService} from '../services/messagingService';
import type {
  AdminApiKeyInfo,
  AdminFcmStatus,
  AndroidApkConfig,
  BrandProfile,
  ChatMessage,
  ConversationSummary,
  HostingStorageStats,
  KeywordRepliesConfig,
  PwaInstallRecord,
  SequenceKey,
  VideoGalleryItem,
  WelcomeCallConfig,
  WelcomeConfig,
} from '../types/chat';
import {AutoReplySetupCard} from './AutoReplySetupCard';
import {KeywordRepliesPanel} from './KeywordRepliesPanel';
import {MessageBubble} from './MessageBubble';

interface AdminPageProps {
  isOnline: boolean;
  isInstalled: boolean;
  brandProfile: BrandProfile;
  onClose: () => void;
}

type AdminSection =
  | 'overview'
  | 'inbox'
  | 'blockedUsers'
  | 'autoReplies'
  | 'welcomeCall'
  | 'videoGallery'
  | 'postCode'
  | 'keywordReplies'
  | 'androidApp'
  | 'branding'
  | 'firebase';

type InboxFilter = 'all' | 'unread' | 'codes' | 'blocked';

function formatTime(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

function formatShortCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) {
    return `${safe}s`;
  }
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatTimerClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function isLiveCallFresh(conv: ConversationSummary, nowMs: number): boolean {
  if (conv.blocked || !conv.activeCallType) return false;
  const updatedAt = conv.activeCallUpdatedAt ?? 0;
  return updatedAt > 0 && nowMs - updatedAt < 25_000;
}

function formatLiveCallStatus(conv: ConversationSummary, nowMs: number): string {
  if (conv.activeCallPhase === 'connecting') {
    return 'Connecting...';
  }
  if (conv.activeCallPhase !== 'connected') {
    return 'Ringing...';
  }
  const startedAt = conv.activeCallStartedAt ?? nowMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  return `${formatShortCallDuration(elapsedSec)} (${formatTimerClock(elapsedSec)})`;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Saved video';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const AdminPage: React.FC<AdminPageProps> = ({
  isOnline,
  isInstalled,
  brandProfile,
  onClose,
}) => {
  const [authUser, setAuthUser] = useState<User | null>(() => auth.currentUser);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [isVerifyingAdmin, setIsVerifyingAdmin] = useState<boolean>(false);
  const [isServerAdminVerified, setIsServerAdminVerified] =
    useState<boolean>(false);
  const [authorizedAdminEmails, setAuthorizedAdminEmails] = useState<string[]>(
    [],
  );
  const [newAdminEmailInput, setNewAdminEmailInput] = useState('');
  const [isUpdatingAdminEmails, setIsUpdatingAdminEmails] = useState(false);
  const [adminEmailActionError, setAdminEmailActionError] = useState<
    string | null
  >(null);
  const [adminEmailActionSuccess, setAdminEmailActionSuccess] = useState<
    string | null
  >(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);

  // Hosting storage dashboard state
  const [storageStats, setStorageStats] =
    useState<HostingStorageStats | null>(null);
  const [isLoadingStorageStats, setIsLoadingStorageStats] = useState(false);
  const [storageStatsError, setStorageStatsError] = useState<string | null>(
    null,
  );
  const [fcmStatus, setFcmStatus] = useState<AdminFcmStatus | null>(null);
  const [fcmStatusError, setFcmStatusError] = useState<string | null>(null);
  const [copiedHelperKey, setCopiedHelperKey] = useState<
    'domain' | 'baseUrl' | 'rawKey' | null
  >(null);

  // External Admin App API Keys & CORS state
  const [adminApiKeys, setAdminApiKeys] = useState<AdminApiKeyInfo[]>([]);
  const [allowedCorsOrigins, setAllowedCorsOrigins] = useState<string[]>([]);
  const [serverApiOrigin, setServerApiOrigin] = useState<string>('');
  const [newApiKeyLabel, setNewApiKeyLabel] = useState('AI Studio Admin App');
  const [newlyCreatedRawKey, setNewlyCreatedRawKey] = useState<string | null>(
    null,
  );
  const [isCreatingApiKey, setIsCreatingApiKey] = useState(false);
  const [revokingApiKeyId, setRevokingApiKeyId] = useState<string | null>(null);
  const [newCorsOriginInput, setNewCorsOriginInput] = useState('');
  const [isUpdatingCorsOrigins, setIsUpdatingCorsOrigins] = useState(false);
  const [apiKeyActionError, setApiKeyActionError] = useState<string | null>(
    null,
  );
  const [apiKeyActionSuccess, setApiKeyActionSuccess] = useState<string | null>(
    null,
  );

  // Navigation & Drawer state
  const [activeSection, setActiveSection] = useState<AdminSection>('overview');
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isDesktopSidebarOpen, setIsDesktopSidebarOpen] = useState(true);

  // Inbox & Live thread state
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const [mobileThreadOpen, setMobileThreadOpen] = useState(false);
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('all');
  const [inboxSearch, setInboxSearch] = useState('');
  const [threadMessages, setThreadMessages] = useState<ChatMessage[]>([]);
  const [replyText, setReplyText] = useState('');
  const [isSendingReply, setIsSendingReply] = useState(false);
  const [adminReplyError, setAdminReplyError] = useState<string | null>(null);
  const [isSendingAudioReply, setIsSendingAudioReply] = useState(false);
  const [isRecordingAdminVoice, setIsRecordingAdminVoice] = useState(false);
  const [adminRecordingSec, setAdminRecordingSec] = useState(0);
  const [adminVoiceError, setAdminVoiceError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [togglingBlockSessionId, setTogglingBlockSessionId] = useState<
    string | null
  >(null);
  const [blockActionError, setBlockActionError] = useState<string | null>(null);
  const [liveCallTickMs, setLiveCallTickMs] = useState<number>(() => Date.now());
  const adminAudioInputRef = useRef<HTMLInputElement | null>(null);
  const adminRecorderRef = useRef<MediaRecorder | null>(null);
  const adminStreamRef = useRef<MediaStream | null>(null);
  const adminChunksRef = useRef<Blob[]>([]);
  const adminRecordStartRef = useRef<number>(0);
  const adminRecordTimerRef = useRef<number | null>(null);
  const adminSendOnStopRef = useRef<boolean>(false);
  const selectedSessionIdRef = useRef<string | null>(null);

  // Install analytics state
  const [pwaInstalls, setPwaInstalls] = useState<PwaInstallRecord[]>([]);
  const [installsError, setInstallsError] = useState<string | null>(null);

  // Branding state
  const [brandName, setBrandName] = useState(brandProfile.displayName);
  const [brandAppName, setBrandAppName] = useState(brandProfile.appName || '');
  const [brandLogoUrl, setBrandLogoUrl] = useState(brandProfile.logoDataUrl);
  const [brandAppIconUrl, setBrandAppIconUrl] = useState(
    brandProfile.appIconDataUrl,
  );
  const [brandDirty, setBrandDirty] = useState(false);
  const [isSavingBrand, setIsSavingBrand] = useState(false);
  const [brandSaved, setBrandSaved] = useState(false);
  const [brandError, setBrandError] = useState<string | null>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const appIconInputRef = useRef<HTMLInputElement | null>(null);

  // Sequence setup tabs
  const [activeSetupTab, setActiveSetupTab] = useState<
    'welcome' | 'secondReply' | 'thirdReply' | 'fourthReply'
  >('welcome');
  const [activeCallReplyTab, setActiveCallReplyTab] = useState<
    'afterCall' | 'repeatCall'
  >('afterCall');
  const [activePostCodeTab, setActivePostCodeTab] = useState<
    'codePrompt' | 'postCodeReply'
  >('codePrompt');

  const [sequenceConfigs, setSequenceConfigs] = useState<
    Record<SequenceKey, WelcomeConfig>
  >({
    welcome: {enabled: true, messages: []},
    secondReply: {enabled: true, messages: []},
    thirdReply: {enabled: true, messages: []},
    fourthReply: {enabled: true, messages: []},
    afterCall: {enabled: true, messages: []},
    repeatCall: {enabled: true, messages: []},
    codePrompt: {enabled: true, messages: []},
    postCodeReply: {enabled: true, messages: []},
  });
  const [sequenceLoadStates, setSequenceLoadStates] = useState<
    Record<SequenceKey, 'loading' | 'loaded' | 'error'>
  >({
    welcome: 'loading',
    secondReply: 'loading',
    thirdReply: 'loading',
    fourthReply: 'loading',
    afterCall: 'loading',
    repeatCall: 'loading',
    codePrompt: 'loading',
    postCodeReply: 'loading',
  });
  const [welcomeCallLoadState, setWelcomeCallLoadState] = useState<
    'loading' | 'loaded' | 'error'
  >('loading');
  const [keywordRepliesConfig, setKeywordRepliesConfig] =
    useState<KeywordRepliesConfig>({
      enabled: true,
      rules: [],
    });
  const [keywordRepliesLoadState, setKeywordRepliesLoadState] = useState<
    'loading' | 'loaded' | 'error'
  >('loading');
  const [firebaseLoadError, setFirebaseLoadError] = useState<string | null>(
    null,
  );
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  // Custom code approval video & timer state
  const [showCustomCallPanel, setShowCustomCallPanel] = useState(false);
  const [customVideoId, setCustomVideoId] = useState('');
  const [customVideoFileName, setCustomVideoFileName] = useState('');
  const [customVideoMimeType, setCustomVideoMimeType] = useState('video/mp4');
  const [customVideoUrl, setCustomVideoUrl] = useState('');
  const [customDurationMin, setCustomDurationMin] = useState<number>(10);
  const [customUploadPercent, setCustomUploadPercent] = useState<number | null>(
    null,
  );
  const [isUploadingCustomVideo, setIsUploadingCustomVideo] = useState(false);
  const [isSavingCustomCall, setIsSavingCustomCall] = useState(false);
  const [customCallError, setCustomCallError] = useState<string | null>(null);
  const [customCallSavedMsg, setCustomCallSavedMsg] = useState<string | null>(
    null,
  );
  const customVideoInputRef = useRef<HTMLInputElement | null>(null);

  // Welcome call setup state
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
  const [callDirty, setCallDirty] = useState(false);
  const [isSavingCall, setIsSavingCall] = useState(false);
  const [callSaved, setCallSaved] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);

  // Reusable Video Gallery state
  const [galleryVideos, setGalleryVideos] = useState<VideoGalleryItem[]>([]);
  const [galleryLoadState, setGalleryLoadState] = useState<
    'idle' | 'loading' | 'loaded' | 'error'
  >('idle');
  const [gallerySyncWarning, setGallerySyncWarning] = useState<string | null>(
    null,
  );
  const [galleryError, setGalleryError] = useState<string | null>(null);
  const [gallerySuccessMsg, setGallerySuccessMsg] = useState<string | null>(
    null,
  );
  const [gallerySearch, setGallerySearch] = useState('');
  const [isUploadingGalleryVideo, setIsUploadingGalleryVideo] = useState(false);
  const [galleryUploadPercent, setGalleryUploadPercent] = useState<
    number | null
  >(null);
  const [previewGalleryItem, setPreviewGalleryItem] = useState<{
    item: VideoGalleryItem;
    url: string | null;
    loading: boolean;
  } | null>(null);
  const [editingGalleryId, setEditingGalleryId] = useState<string | null>(null);
  const [editingGalleryTitle, setEditingGalleryTitle] = useState('');
  const [confirmDeleteGalleryId, setConfirmDeleteGalleryId] = useState<
    string | null
  >(null);
  const [deletingGalleryId, setDeletingGalleryId] = useState<string | null>(
    null,
  );
  const [showInboxGalleryPicker, setShowInboxGalleryPicker] = useState(false);
  const [showWelcomeGalleryPicker, setShowWelcomeGalleryPicker] =
    useState(false);
  const galleryVideoInputRef = useRef<HTMLInputElement | null>(null);

  // Android App (.apk) management state
  const [apkConfig, setApkConfig] = useState<AndroidApkConfig>({
    available: false,
    enabled: false,
    fileId: '',
    fileName: '',
    appName: '',
    version: '',
    releaseNote: '',
    sizeBytes: 0,
    downloadCount: 0,
    uploadedAt: 0,
    updatedAt: 0,
    downloadUrl: '',
  });
  const [apkEnabledDraft, setApkEnabledDraft] = useState(true);
  const [apkAppNameDraft, setApkAppNameDraft] = useState('');
  const [apkVersionDraft, setApkVersionDraft] = useState('');
  const [apkReleaseNoteDraft, setApkReleaseNoteDraft] = useState('');
  const [apkUploadPercent, setApkUploadPercent] = useState<number | null>(null);
  const [isUploadingApk, setIsUploadingApk] = useState(false);
  const [isSavingApk, setIsSavingApk] = useState(false);
  const [isDeletingApk, setIsDeletingApk] = useState(false);
  const [confirmDeleteApk, setConfirmDeleteApk] = useState(false);
  const [apkError, setApkError] = useState<string | null>(null);
  const [apkSuccessMsg, setApkSuccessMsg] = useState<string | null>(null);
  const apkFileInputRef = useRef<HTMLInputElement | null>(null);

  const threadScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const threadBottomRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollThreadRef = useRef<boolean>(true);

  const isAdmin = Boolean(authUser && isServerAdminVerified);

  useEffect(() => {
    if (!brandDirty) {
      setBrandName(brandProfile.displayName);
      setBrandAppName(brandProfile.appName || '');
      setBrandLogoUrl(brandProfile.logoDataUrl);
      setBrandAppIconUrl(brandProfile.appIconDataUrl);
    }
  }, [brandProfile, brandDirty]);

  const formatAuthErrorMessage = (err: unknown): string => {
    const code = (err as {code?: unknown})?.code;
    const msg = err instanceof Error ? err.message : '';
    if (
      code === 'auth/unauthorized-domain' ||
      msg.includes('auth/unauthorized-domain')
    ) {
      const host =
        typeof window !== 'undefined' ? window.location.hostname : '';
      return `This domain (${host}) is not authorized in Firebase Authentication for "${activeFirebaseConfig.projectId}". Add "${host}" under Firebase Console → Authentication → Settings → Authorized domains.`;
    }
    if (
      code === 'auth/configuration-not-found' ||
      code === 'auth/operation-not-allowed' ||
      msg.includes('configuration-not-found') ||
      msg.includes('operation-not-allowed')
    ) {
      return `Google Sign-In is not enabled yet in Firebase Authentication for "${activeFirebaseConfig.projectId}". Open Firebase Console → Authentication → Get started → Sign-in method → enable Google.`;
    }
    return msg || 'Google sign-in failed.';
  };

  useEffect(() => {
    void getRedirectResult(auth).catch((err: unknown) => {
      setAuthError(formatAuthErrorMessage(err));
    });
    const unsub = onAuthStateChanged(auth, (user) => {
      setAuthUser(user);
      setAuthReady(true);
      if (!user) {
        setIsServerAdminVerified(false);
        setIsVerifyingAdmin(false);
        setAuthorizedAdminEmails([]);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!authUser) {
      setIsServerAdminVerified(false);
      setIsVerifyingAdmin(false);
      return;
    }

    let active = true;
    setIsVerifyingAdmin(true);
    setAuthError(null);

    void getMessagingService()
      .verifyAdminSession()
      .then((res) => {
        if (!active) return;
        setIsServerAdminVerified(Boolean(res.ok));
        setAuthorizedAdminEmails(
          Array.isArray(res.adminEmails) ? res.adminEmails : [],
        );
      })
      .catch((err) => {
        if (!active) return;
        setIsServerAdminVerified(false);
        setAuthorizedAdminEmails([]);
        const msg = err instanceof Error ? err.message : '';
        if (
          msg &&
          !msg.toLowerCase().includes('not authorized')
        ) {
          setAuthError(msg);
        }
      })
      .finally(() => {
        if (active) {
          setIsVerifyingAdmin(false);
        }
      });

    return () => {
      active = false;
    };
  }, [authUser]);

  // Load conversations and saved auto-reply/video setups from Firebase
  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    const service = getMessagingService();
    setFirebaseLoadError(null);
    setWelcomeCallLoadState('loading');
    setKeywordRepliesLoadState('loading');
    setSequenceLoadStates({
      welcome: 'loading',
      secondReply: 'loading',
      thirdReply: 'loading',
      fourthReply: 'loading',
      afterCall: 'loading',
      repeatCall: 'loading',
      codePrompt: 'loading',
      postCodeReply: 'loading',
    });

    const recordLoadError = (err: unknown) => {
      if (!active) return;
      const msg = err instanceof Error ? err.message : String(err);
      setFirebaseLoadError((prev) => prev ?? msg);
    };

    const unsubConversations = service.subscribeConversations(
      (list) => {
        if (!active) return;
        setConversations(list);
        setSelectedSessionId((prev) => {
          if (prev && list.some((c) => c.sessionId === prev)) {
            return prev;
          }
          return list[0]?.sessionId ?? null;
        });
      },
      (err) => {
        recordLoadError(err);
      },
    );

    const keys: SequenceKey[] = [
      'welcome',
      'secondReply',
      'thirdReply',
      'fourthReply',
      'afterCall',
      'repeatCall',
      'codePrompt',
      'postCodeReply',
    ];
    keys.forEach((key) => {
      void service
        .getSequenceConfig(key, true, reloadNonce > 0)
        .then((cfg) => {
          if (!active) return;
          setSequenceConfigs((prev) => ({
            ...prev,
            [key]: cfg,
          }));
          setSequenceLoadStates((prev) => ({
            ...prev,
            [key]: 'loaded',
          }));
        })
        .catch((err) => {
          if (!active) return;
          setSequenceLoadStates((prev) => ({
            ...prev,
            [key]: 'error',
          }));
          recordLoadError(err);
        });
    });

    void service
      .getWelcomeCallConfig()
      .then((cfg) => {
        if (!active) return;
        setWelcomeCallConfig(cfg);
        setCallDirty(false);
        setWelcomeCallLoadState('loaded');
      })
      .catch((err) => {
        if (!active) return;
        setWelcomeCallLoadState('error');
        recordLoadError(err);
      });

    void service
      .getKeywordRepliesConfig(true, reloadNonce > 0)
      .then((cfg) => {
        if (!active) return;
        setKeywordRepliesConfig(cfg);
        setKeywordRepliesLoadState('loaded');
      })
      .catch((err) => {
        if (!active) return;
        setKeywordRepliesLoadState('error');
        recordLoadError(err);
      });

    return () => {
      active = false;
      unsubConversations();
    };
  }, [isAdmin, reloadNonce]);

  // Subscribe to PWA install analytics only while Overview section is active
  useEffect(() => {
    if (!isAdmin || activeSection !== 'overview') return;
    let active = true;
    const service = getMessagingService();
    setInstallsError(null);
    const unsubInstalls = service.subscribePwaInstalls(
      (list) => {
        if (!active) return;
        setPwaInstalls(list);
        setInstallsError(null);
      },
      (err) => {
        if (!active) return;
        setInstallsError(err.message);
      },
    );

    return () => {
      active = false;
      unsubInstalls();
    };
  }, [isAdmin, activeSection, reloadNonce]);

  const loadVideoGallery = async (forceRefresh = false) => {
    setGalleryLoadState((prev) => (prev === 'loaded' && !forceRefresh ? prev : 'loading'));
    setGalleryError(null);
    try {
      const {items, rulesWarning} =
        await getMessagingService().getVideoGallery(forceRefresh);
      setGalleryVideos(items);
      setGallerySyncWarning(rulesWarning);
      setGalleryLoadState('loaded');
    } catch (err) {
      setGalleryLoadState('error');
      setGalleryError(
        err instanceof Error ? err.message : 'Failed to load video gallery.',
      );
    }
  };

  const loadHostingStorageStats = async () => {
    setIsLoadingStorageStats(true);
    setStorageStatsError(null);
    setFcmStatusError(null);
    setApiKeyActionError(null);
    try {
      const [statsResult, fcmResult, apiKeysResult] = await Promise.allSettled([
        getMessagingService().getHostingStorageStats(),
        getMessagingService().getAdminFcmStatus(),
        getMessagingService().getAdminApiKeys(),
      ]);
      if (statsResult.status === 'fulfilled') {
        setStorageStats(statsResult.value);
      } else {
        setStorageStatsError(
          statsResult.reason instanceof Error
            ? statsResult.reason.message
            : 'Failed to load hosting server storage stats.',
        );
      }
      if (fcmResult.status === 'fulfilled') {
        setFcmStatus(fcmResult.value);
      } else {
        setFcmStatusError(
          fcmResult.reason instanceof Error
            ? fcmResult.reason.message
            : 'Failed to load FCM push status.',
        );
      }
      if (apiKeysResult.status === 'fulfilled') {
        setAdminApiKeys(apiKeysResult.value.keys || []);
        setAllowedCorsOrigins(apiKeysResult.value.allowedOrigins || []);
        setServerApiOrigin(apiKeysResult.value.serverOrigin || '');
      } else {
        setApiKeyActionError(
          apiKeysResult.reason instanceof Error
            ? apiKeysResult.reason.message
            : 'Failed to load Admin API keys.',
        );
      }
    } finally {
      setIsLoadingStorageStats(false);
    }
  };

  const loadAdminApkConfig = async () => {
    try {
      const cfg = await getMessagingService().getAdminApkConfig();
      setApkConfig(cfg);
      setApkEnabledDraft(cfg.fileId ? cfg.enabled : true);
      setApkAppNameDraft(cfg.appName || '');
      setApkVersionDraft(cfg.version || '');
      setApkReleaseNoteDraft(cfg.releaseNote || '');
    } catch (err) {
      setApkError(
        err instanceof Error ? err.message : 'Failed to load Android APK config.',
      );
    }
  };

  useEffect(() => {
    if (!isAdmin) return;
    if (reloadNonce > 0) {
      void loadVideoGallery(true);
      void loadAdminApkConfig();
      if (activeSection === 'firebase') {
        void loadHostingStorageStats();
      }
      return;
    }
    if (galleryLoadState === 'idle') {
      void loadVideoGallery(false);
    }
    void loadAdminApkConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, reloadNonce]);

  useEffect(() => {
    if (!isAdmin) return;
    if (activeSection === 'firebase') {
      void loadHostingStorageStats();
    } else if (activeSection === 'androidApp') {
      void loadAdminApkConfig();
    }
  }, [isAdmin, activeSection]);

  // Subscribe to selected customer thread in real time
  useEffect(() => {
    if (!isAdmin || !selectedSessionId) {
      setThreadMessages([]);
      return;
    }

    shouldAutoScrollThreadRef.current = true;
    let hasLoadedInitial = false;
    let prevCount = 0;
    let prevLastId: string | null = null;

    const service = getMessagingService();
    const unsubMessages = service.subscribeConversationMessages(
      selectedSessionId,
      (msgs) => {
        setThreadMessages(msgs);
        const lastId = msgs.length > 0 ? msgs[msgs.length - 1].id : null;
        const hasNewMessage =
          msgs.length > prevCount || (lastId !== null && lastId !== prevLastId);
        const shouldScroll =
          !hasLoadedInitial ||
          (hasNewMessage && shouldAutoScrollThreadRef.current);
        const scrollBehavior: ScrollBehavior = hasLoadedInitial
          ? 'smooth'
          : 'auto';

        hasLoadedInitial = true;
        prevCount = msgs.length;
        prevLastId = lastId;

        if (shouldScroll) {
          window.requestAnimationFrame(() => {
            const container = threadScrollContainerRef.current;
            if (container) {
              container.scrollTo({
                top: container.scrollHeight,
                behavior: scrollBehavior,
              });
            }
          });
        }
      },
    );

    void service.markConversationRead(selectedSessionId).catch(() => {});

    return () => {
      unsubMessages();
    };
  }, [isAdmin, selectedSessionId]);

  const selectedConv =
    conversations.find((c) => c.sessionId === selectedSessionId) ?? null;

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
    setBlockActionError(null);
  }, [selectedSessionId]);

  const hasAnyActiveCall = useMemo(
    () => conversations.some((c) => !c.blocked && Boolean(c.activeCallType)),
    [conversations],
  );

  useEffect(() => {
    if (!hasAnyActiveCall) return;
    setLiveCallTickMs(Date.now());
    const timer = window.setInterval(() => {
      setLiveCallTickMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasAnyActiveCall]);

  useEffect(() => {
    setCustomCallError(null);
    setCustomCallSavedMsg(null);
    setCustomUploadPercent(null);

    if (!selectedConv) {
      setShowCustomCallPanel(false);
      setCustomVideoId('');
      setCustomVideoFileName('');
      setCustomVideoMimeType('video/mp4');
      setCustomVideoUrl('');
      setCustomDurationMin(10);
      return;
    }

    setShowCustomCallPanel(
      Boolean(
        selectedConv.submittedCode ||
          selectedConv.codeStatus === 'pending' ||
          selectedConv.codeStatus === 'approved',
      ),
    );

    const vid = selectedConv.customCallVideoId || '';
    const mime = selectedConv.customCallVideoMimeType || 'video/mp4';
    setCustomVideoId(vid);
    setCustomVideoFileName(selectedConv.customCallVideoFileName || '');
    setCustomVideoMimeType(mime);
    setCustomVideoUrl('');
    setCustomDurationMin(
      selectedConv.customCallDurationMin >= 1
        ? selectedConv.customCallDurationMin
        : 10,
    );

    let active = true;
    if (vid) {
      void resolveFirestoreVideoUrl(vid, mime)
        .then((url) => {
          if (active && url) {
            setCustomVideoUrl(url);
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
    };
  }, [
    selectedSessionId,
    selectedConv?.customCallVideoId,
    selectedConv?.customCallDurationMin,
    selectedConv?.codeStatus,
    selectedConv?.submittedCode,
  ]);

  // Close mobile menu on Escape
  useEffect(() => {
    if (!isMobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobileMenuOpen]);

  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setIsSigningIn(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const code = (err as {code?: unknown})?.code;
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment'
      ) {
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch (redirectErr) {
          setAuthError(formatAuthErrorMessage(redirectErr));
        }
      } else {
        setAuthError(formatAuthErrorMessage(err));
      }
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await signOut(auth).catch(() => {});
    setIsServerAdminVerified(false);
    setAuthorizedAdminEmails([]);
    setAdminEmailActionError(null);
    setAdminEmailActionSuccess(null);
    setConversations([]);
    setSelectedSessionId(null);
    setThreadMessages([]);
    setStorageStats(null);
    setFcmStatus(null);
    setAdminApiKeys([]);
    setAllowedCorsOrigins([]);
    setNewlyCreatedRawKey(null);
  };

  const handleAddAuthorizedAdminEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = newAdminEmailInput.trim().toLowerCase();
    setAdminEmailActionError(null);
    setAdminEmailActionSuccess(null);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
      setAdminEmailActionError('Please enter a valid Gmail or email address.');
      return;
    }
    if (authorizedAdminEmails.includes(candidate)) {
      setAdminEmailActionError('This email is already authorized.');
      return;
    }
    if (authorizedAdminEmails.length >= 5) {
      setAdminEmailActionError(
        'Maximum 5 admin emails allowed. Remove an unused one first.',
      );
      return;
    }

    setIsUpdatingAdminEmails(true);
    try {
      const next = [...authorizedAdminEmails, candidate];
      const saved =
        await getMessagingService().updateAuthorizedAdminEmails(next);
      setAuthorizedAdminEmails(saved);
      setNewAdminEmailInput('');
      setAdminEmailActionSuccess(
        `Added ${candidate}. You can now sign in with this Google account too.`,
      );
      window.setTimeout(() => setAdminEmailActionSuccess(null), 3500);
    } catch (err) {
      setAdminEmailActionError(
        err instanceof Error ? err.message : 'Failed to update admin emails.',
      );
    } finally {
      setIsUpdatingAdminEmails(false);
    }
  };

  const handleRemoveAuthorizedAdminEmail = async (emailToRemove: string) => {
    setAdminEmailActionError(null);
    setAdminEmailActionSuccess(null);
    if (authorizedAdminEmails.length <= 1) {
      setAdminEmailActionError('At least one admin email must remain active.');
      return;
    }
    setIsUpdatingAdminEmails(true);
    try {
      const next = authorizedAdminEmails.filter((e) => e !== emailToRemove);
      const saved =
        await getMessagingService().updateAuthorizedAdminEmails(next);
      setAuthorizedAdminEmails(saved);
      setAdminEmailActionSuccess(`Removed ${emailToRemove} from admin access.`);
      window.setTimeout(() => setAdminEmailActionSuccess(null), 3000);
      if (
        authUser?.email?.toLowerCase() === emailToRemove.toLowerCase()
      ) {
        await handleSignOut();
      }
    } catch (err) {
      setAdminEmailActionError(
        err instanceof Error ? err.message : 'Failed to remove admin email.',
      );
    } finally {
      setIsUpdatingAdminEmails(false);
    }
  };

  const copyTextSynchronously = (text: string): boolean => {
    if (typeof document === 'undefined') return false;
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  };

  const handleCopyText = async (
    text: string,
    key: 'domain' | 'baseUrl' | 'rawKey',
  ) => {
    if (!text) return;
    const copied = copyTextSynchronously(text);
    if (!copied && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedHelperKey(key);
    window.setTimeout(() => setCopiedHelperKey(null), 2000);
  };

  const handleCopyHostname = async () => {
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    await handleCopyText(host, 'domain');
  };

  const handleCreateAdminApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setApiKeyActionError(null);
    setApiKeyActionSuccess(null);
    const label = newApiKeyLabel.trim() || 'Admin Companion App';
    setIsCreatingApiKey(true);
    try {
      const created = await getMessagingService().createAdminApiKey(label);
      setNewlyCreatedRawKey(created.rawKey);
      setAdminApiKeys((prev) => [
        created.key,
        ...prev.filter((k) => k.id !== created.key.id),
      ]);
      setApiKeyActionSuccess(
        'API Key generated! Copy it now — for security it will not be shown in full again.',
      );
    } catch (err) {
      setApiKeyActionError(
        err instanceof Error ? err.message : 'Failed to create Admin API Key.',
      );
    } finally {
      setIsCreatingApiKey(false);
    }
  };

  const handleRevokeAdminApiKey = async (keyId: string) => {
    setApiKeyActionError(null);
    setApiKeyActionSuccess(null);
    setRevokingApiKeyId(keyId);
    try {
      await getMessagingService().revokeAdminApiKey(keyId);
      setAdminApiKeys((prev) => prev.filter((k) => k.id !== keyId));
      setApiKeyActionSuccess('API Key revoked and blocked immediately.');
      window.setTimeout(() => setApiKeyActionSuccess(null), 3000);
    } catch (err) {
      setApiKeyActionError(
        err instanceof Error ? err.message : 'Failed to revoke Admin API Key.',
      );
    } finally {
      setRevokingApiKeyId(null);
    }
  };

  const handleAddCorsOrigin = async (e: React.FormEvent) => {
    e.preventDefault();
    setApiKeyActionError(null);
    setApiKeyActionSuccess(null);
    const candidate = newCorsOriginInput.trim();
    if (!candidate) return;
    setIsUpdatingCorsOrigins(true);
    try {
      const saved = await getMessagingService().updateAdminCorsOrigins([
        ...allowedCorsOrigins,
        candidate,
      ]);
      setAllowedCorsOrigins(saved);
      setNewCorsOriginInput('');
      setApiKeyActionSuccess('Allowed CORS origin added.');
      window.setTimeout(() => setApiKeyActionSuccess(null), 3000);
    } catch (err) {
      setApiKeyActionError(
        err instanceof Error ? err.message : 'Failed to update CORS origins.',
      );
    } finally {
      setIsUpdatingCorsOrigins(false);
    }
  };

  const handleRemoveCorsOrigin = async (originToRemove: string) => {
    setApiKeyActionError(null);
    setApiKeyActionSuccess(null);
    setIsUpdatingCorsOrigins(true);
    try {
      const saved = await getMessagingService().updateAdminCorsOrigins(
        allowedCorsOrigins.filter((o) => o !== originToRemove),
      );
      setAllowedCorsOrigins(saved);
      setApiKeyActionSuccess('CORS origin removed.');
      window.setTimeout(() => setApiKeyActionSuccess(null), 3000);
    } catch (err) {
      setApiKeyActionError(
        err instanceof Error ? err.message : 'Failed to update CORS origins.',
      );
    } finally {
      setIsUpdatingCorsOrigins(false);
    }
  };

  const handleRetryFirebaseLoad = async () => {
    try {
      if (auth.currentUser) {
        await auth.currentUser.getIdToken(true);
      }
    } catch {
      // Proceed with reload attempt
    }
    setReloadNonce((n) => n + 1);
  };

  const cleanupAdminRecording = () => {
    if (adminRecordTimerRef.current) {
      window.clearInterval(adminRecordTimerRef.current);
      adminRecordTimerRef.current = null;
    }
    adminStreamRef.current?.getTracks().forEach((t) => t.stop());
    adminStreamRef.current = null;
    adminRecorderRef.current = null;
    setIsRecordingAdminVoice(false);
    setAdminRecordingSec(0);
  };

  useEffect(() => {
    setAdminVoiceError(null);
    setAdminReplyError(null);
    adminSendOnStopRef.current = false;
    if (
      adminRecorderRef.current &&
      adminRecorderRef.current.state !== 'inactive'
    ) {
      adminRecorderRef.current.stop();
    } else {
      cleanupAdminRecording();
    }
  }, [selectedSessionId]);

  useEffect(() => {
    return () => {
      adminSendOnStopRef.current = false;
      if (adminRecordTimerRef.current) {
        window.clearInterval(adminRecordTimerRef.current);
      }
      adminStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const handleReplySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || !selectedSessionId || isSendingReply) return;

    setAdminReplyError(null);
    setIsSendingReply(true);
    shouldAutoScrollThreadRef.current = true;
    try {
      await getMessagingService().sendAdminReply(selectedSessionId, trimmed);
      setReplyText('');
    } catch (err) {
      setAdminReplyError(
        err instanceof Error ? err.message : 'Failed to send reply.',
      );
    } finally {
      setIsSendingReply(false);
    }
  };

  const handleAdminAudioFileSelected = async (files: FileList | null) => {
    const file = files?.[0];
    const targetSessionId = selectedSessionId;
    if (!file || !targetSessionId || isSendingAudioReply) return;

    if (!file.type.startsWith('audio/')) {
      setAdminVoiceError('Please select a valid audio file (MP3, WAV, M4A, OGG).');
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      setAdminVoiceError('Audio file is too large (max 25 MB).');
      return;
    }

    setAdminVoiceError(null);
    setIsSendingAudioReply(true);
    shouldAutoScrollThreadRef.current = true;
    try {
      const rawId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const storageId = `admaud_${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      const localUrl = await saveAudioBlob(storageId, file);
      const durationSec = await probeAudioDuration(localUrl);
      await getMessagingService().sendAdminAudioReply(targetSessionId, {
        storageId,
        mimeType: file.type || 'audio/mpeg',
        durationSec,
        fileName: file.name,
      });
    } catch (err) {
      setAdminVoiceError(
        err instanceof Error ? err.message : 'Failed to send voice file.',
      );
    } finally {
      setIsSendingAudioReply(false);
    }
  };

  const startAdminVoiceRecording = async () => {
    const targetSessionId = selectedSessionId;
    if (!targetSessionId || isSendingAudioReply || isRecordingAdminVoice) return;
    setAdminVoiceError(null);

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setAdminVoiceError('Voice recording is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      adminStreamRef.current = stream;
      adminChunksRef.current = [];
      adminSendOnStopRef.current = false;

      const recorder = new MediaRecorder(stream);
      adminRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) {
          adminChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const shouldSend =
          adminSendOnStopRef.current &&
          selectedSessionIdRef.current === targetSessionId;
        const durationSec = Math.max(
          1,
          Math.round((Date.now() - adminRecordStartRef.current) / 1000),
        );
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(adminChunksRef.current, {type: mimeType});
        adminChunksRef.current = [];
        cleanupAdminRecording();

        if (shouldSend && blob.size > 0) {
          setIsSendingAudioReply(true);
          shouldAutoScrollThreadRef.current = true;
          const rawId =
            typeof crypto !== 'undefined' &&
            typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const storageId = `admrec_${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
          void saveAudioBlob(storageId, blob)
            .then(() =>
              getMessagingService().sendAdminAudioReply(targetSessionId, {
                storageId,
                mimeType,
                durationSec,
                fileName: `Voice note (${formatTimerClock(durationSec)})`,
              }),
            )
            .catch((err) => {
              setAdminVoiceError(
                err instanceof Error
                  ? err.message
                  : 'Failed to send voice recording.',
              );
            })
            .finally(() => {
              setIsSendingAudioReply(false);
            });
        }
      };

      adminRecordStartRef.current = Date.now();
      setAdminRecordingSec(0);
      setIsRecordingAdminVoice(true);
      recorder.start();

      adminRecordTimerRef.current = window.setInterval(() => {
        setAdminRecordingSec((prev) => prev + 1);
      }, 1000);
    } catch {
      cleanupAdminRecording();
      setAdminVoiceError('Microphone permission is required to record voice.');
    }
  };

  const cancelAdminVoiceRecording = () => {
    adminSendOnStopRef.current = false;
    if (
      adminRecorderRef.current &&
      adminRecorderRef.current.state !== 'inactive'
    ) {
      adminRecorderRef.current.stop();
    } else {
      cleanupAdminRecording();
    }
  };

  const stopAndSendAdminVoiceRecording = () => {
    adminSendOnStopRef.current = true;
    if (
      adminRecorderRef.current &&
      adminRecorderRef.current.state !== 'inactive'
    ) {
      adminRecorderRef.current.stop();
    } else {
      cleanupAdminRecording();
    }
  };

  const handleClearSelected = async () => {
    if (!selectedSessionId) return;
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    await getMessagingService().clearConversation(selectedSessionId);
    setConfirmClear(false);
    setMobileThreadOpen(false);
  };

  const handleToggleBlockCustomer = async (
    sessionId: string,
    nextBlocked: boolean,
  ) => {
    if (!sessionId || togglingBlockSessionId) return;
    setBlockActionError(null);
    setTogglingBlockSessionId(sessionId);
    try {
      await getMessagingService().setConversationBlocked(sessionId, nextBlocked);
    } catch (err) {
      setBlockActionError(
        err instanceof Error
          ? err.message
          : 'Failed to update customer block status.',
      );
    } finally {
      setTogglingBlockSessionId(null);
    }
  };

  const handleLogoFileChange = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setBrandError('Please select a valid image file (PNG, JPG, WebP).');
      return;
    }
    setBrandError(null);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      void compressLogoForFirestore(reader.result).then((compressed) => {
        setBrandLogoUrl(compressed);
        setBrandDirty(true);
      });
    };
    reader.readAsDataURL(file);
  };

  const handleAppIconFileChange = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setBrandError('Please select a valid image file (PNG, JPG, WebP).');
      return;
    }
    setBrandError(null);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      void compressAppIconPngForFirestore(reader.result).then((compressed) => {
        setBrandAppIconUrl(compressed);
        setBrandDirty(true);
      });
    };
    reader.readAsDataURL(file);
  };

  const handleSaveBrandProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingBrand) return;
    setIsSavingBrand(true);
    setBrandError(null);
    try {
      const saved = await getMessagingService().saveBrandProfile({
        displayName: brandName,
        appName: brandAppName,
        logoDataUrl: brandLogoUrl,
        appIconDataUrl: brandAppIconUrl,
      });
      setBrandName(saved.displayName);
      setBrandAppName(saved.appName);
      setBrandLogoUrl(saved.logoDataUrl);
      setBrandAppIconUrl(saved.appIconDataUrl);
      setBrandDirty(false);
      setBrandSaved(true);
      window.setTimeout(() => setBrandSaved(false), 1800);
    } catch (err) {
      setBrandError(
        err instanceof Error ? err.message : 'Failed to save name & logo.',
      );
    } finally {
      setIsSavingBrand(false);
    }
  };

  const persistWelcomeCallConfig = async (next: WelcomeCallConfig) => {
    setIsSavingCall(true);
    setCallError(null);
    try {
      const saved = await getMessagingService().saveWelcomeCallConfig(next);
      setWelcomeCallConfig(saved);
      setCallDirty(false);
      setCallSaved(true);
      window.setTimeout(() => setCallSaved(false), 1800);
    } catch (err) {
      setCallError(
        err instanceof Error
          ? err.message
          : 'Failed to save Welcome Call setup.',
      );
    } finally {
      setIsSavingCall(false);
    }
  };

  const handleApkFileSelected = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file || isUploadingApk) return;
    setApkError(null);
    setApkSuccessMsg(null);
    setConfirmDeleteApk(false);
    setIsUploadingApk(true);
    setApkUploadPercent(0);
    try {
      const rawId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const apkId = `apk_${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      const uploaded = await uploadApkToHosting(apkId, file, (pct) => {
        setApkUploadPercent(pct);
      });

      const resolvedAppName =
        apkAppNameDraft.trim() ||
        brandAppName.trim() ||
        brandName.trim() ||
        file.name.replace(/\.apk$/i, '').slice(0, 64);

      const saved = await getMessagingService().saveAdminApkConfig({
        enabled: true,
        fileId: uploaded.fileId,
        fileName: uploaded.fileName,
        appName: resolvedAppName,
        version: apkVersionDraft.trim(),
        releaseNote: apkReleaseNoteDraft.trim(),
        sizeBytes: uploaded.sizeBytes,
      });

      setApkConfig(saved);
      setApkEnabledDraft(saved.enabled);
      setApkAppNameDraft(saved.appName);
      setApkVersionDraft(saved.version);
      setApkReleaseNoteDraft(saved.releaseNote);
      setApkSuccessMsg(
        `"${saved.fileName}" uploaded and active for customer download.`,
      );
      window.setTimeout(() => setApkSuccessMsg(null), 4000);
    } catch (err) {
      setApkError(
        err instanceof Error ? err.message : 'Failed to upload Android APK.',
      );
    } finally {
      setIsUploadingApk(false);
      setApkUploadPercent(null);
    }
  };

  const handleSaveApkSettings = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!apkConfig.fileId || isSavingApk || isUploadingApk) return;
    setApkError(null);
    setApkSuccessMsg(null);
    setIsSavingApk(true);
    try {
      const saved = await getMessagingService().saveAdminApkConfig({
        enabled: apkEnabledDraft,
        fileId: apkConfig.fileId,
        fileName: apkConfig.fileName,
        appName: apkAppNameDraft.trim(),
        version: apkVersionDraft.trim(),
        releaseNote: apkReleaseNoteDraft.trim(),
        sizeBytes: apkConfig.sizeBytes,
      });
      setApkConfig(saved);
      setApkEnabledDraft(saved.enabled);
      setApkSuccessMsg('Android APK settings saved.');
      window.setTimeout(() => setApkSuccessMsg(null), 3000);
    } catch (err) {
      setApkError(
        err instanceof Error ? err.message : 'Failed to save APK settings.',
      );
    } finally {
      setIsSavingApk(false);
    }
  };

  const handleToggleApkEnabled = async () => {
    const nextEnabled = !apkEnabledDraft;
    setApkEnabledDraft(nextEnabled);
    if (!apkConfig.fileId || isSavingApk || isUploadingApk) return;
    setApkError(null);
    setApkSuccessMsg(null);
    setIsSavingApk(true);
    try {
      const saved = await getMessagingService().saveAdminApkConfig({
        enabled: nextEnabled,
        fileId: apkConfig.fileId,
        fileName: apkConfig.fileName,
        appName: apkAppNameDraft.trim(),
        version: apkVersionDraft.trim(),
        releaseNote: apkReleaseNoteDraft.trim(),
        sizeBytes: apkConfig.sizeBytes,
      });
      setApkConfig(saved);
      setApkEnabledDraft(saved.enabled);
      setApkSuccessMsg(
        saved.enabled
          ? 'Customer APK download enabled.'
          : 'Customer APK download paused (using Browser Home Screen install).',
      );
      window.setTimeout(() => setApkSuccessMsg(null), 3000);
    } catch (err) {
      setApkEnabledDraft(!nextEnabled);
      setApkError(
        err instanceof Error ? err.message : 'Failed to update APK status.',
      );
    } finally {
      setIsSavingApk(false);
    }
  };

  const handleDeleteApk = async () => {
    if (!confirmDeleteApk) {
      setConfirmDeleteApk(true);
      return;
    }
    setApkError(null);
    setApkSuccessMsg(null);
    setIsDeletingApk(true);
    try {
      await getMessagingService().deleteAdminApk();
      setApkConfig({
        available: false,
        enabled: false,
        fileId: '',
        fileName: '',
        appName: '',
        version: '',
        releaseNote: '',
        sizeBytes: 0,
        downloadCount: 0,
        uploadedAt: 0,
        updatedAt: 0,
        downloadUrl: '',
      });
      setConfirmDeleteApk(false);
      setApkSuccessMsg('APK removed from hosting server.');
      window.setTimeout(() => setApkSuccessMsg(null), 3000);
    } catch (err) {
      setApkError(
        err instanceof Error ? err.message : 'Failed to delete APK.',
      );
    } finally {
      setIsDeletingApk(false);
    }
  };

  const uploadAndRegisterGalleryVideo = async (
    file: File,
    onProgress?: (pct: number) => void,
    idPrefix = 'galvid',
  ): Promise<{item: VideoGalleryItem; localUrl: string}> => {
    if (!file.type.startsWith('video/')) {
      throw new Error('Please select a valid video file (MP4, WebM, MOV).');
    }
    if (file.size > 95 * 1024 * 1024) {
      throw new Error('Video file is too large (max ~95 MB for Hosting).');
    }

    const rawId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const videoId = `${idPrefix}_${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const mimeType = file.type || 'video/mp4';

    const localUrl = await saveMediaBlob(videoId, file);
    const [durationSec, thumbnailDataUrl] = await Promise.all([
      probeVideoDuration(localUrl),
      captureVideoThumbnail(localUrl),
    ]);

    await uploadVideoToFirestore(videoId, file, mimeType, onProgress);

    const baseTitle =
      file.name.replace(/\.[^.]+$/, '').trim().slice(0, 120) || 'Saved Video';
    const {item, rulesWarning} =
      await getMessagingService().saveVideoGalleryItem({
        videoId,
        title: baseTitle,
        fileName: file.name,
        mimeType,
        durationSec,
        sizeBytes: file.size,
        thumbnailDataUrl: thumbnailDataUrl || undefined,
      });

    setGalleryVideos((prev) => [
      item,
      ...prev.filter((v) => v.videoId !== item.videoId),
    ]);
    setGalleryLoadState('loaded');
    if (rulesWarning) {
      setGallerySyncWarning(rulesWarning);
    }
    return {item, localUrl};
  };

  const handleWelcomeVideoSelected = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setCallError(null);
    setIsSavingCall(true);
    try {
      const {item, localUrl} = await uploadAndRegisterGalleryVideo(
        file,
        undefined,
        'wcall',
      );
      const nextConfig: WelcomeCallConfig = {
        ...welcomeCallConfig,
        videoId: item.videoId,
        videoFileName: item.fileName,
        videoMimeType: item.mimeType,
        videoDurationSec: item.durationSec,
        videoUrl: localUrl,
      };
      setWelcomeCallConfig(nextConfig);
      await persistWelcomeCallConfig(nextConfig);
    } catch (err) {
      setCallError(
        err instanceof Error
          ? err.message
          : 'Failed to upload welcome call video.',
      );
      setIsSavingCall(false);
    }
  };

  const handleRemoveWelcomeVideo = async () => {
    const nextConfig: WelcomeCallConfig = {
      ...welcomeCallConfig,
      videoId: '',
      videoFileName: '',
      videoMimeType: 'video/mp4',
      videoDurationSec: 0,
      videoUrl: undefined,
    };
    setWelcomeCallConfig(nextConfig);
    await persistWelcomeCallConfig(nextConfig);
  };

  const handleCustomVideoSelected = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setCustomCallError(null);
    setCustomCallSavedMsg(null);
    setIsUploadingCustomVideo(true);
    setCustomUploadPercent(0);
    try {
      const {item, localUrl} = await uploadAndRegisterGalleryVideo(
        file,
        (pct) => {
          setCustomUploadPercent(pct);
        },
        'ccall',
      );
      setCustomVideoId(item.videoId);
      setCustomVideoFileName(item.fileName);
      setCustomVideoMimeType(item.mimeType);
      setCustomVideoUrl(localUrl);
      setCustomCallSavedMsg(`Uploaded & saved "${item.title}" to Gallery`);
      window.setTimeout(() => setCustomCallSavedMsg(null), 2500);
    } catch (err) {
      setCustomCallError(
        err instanceof Error ? err.message : 'Failed to upload custom video.',
      );
    } finally {
      setIsUploadingCustomVideo(false);
    }
  };

  const handleGalleryVideoUpload = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setGalleryError(null);
    setGallerySuccessMsg(null);
    setIsUploadingGalleryVideo(true);
    setGalleryUploadPercent(0);
    try {
      const {item} = await uploadAndRegisterGalleryVideo(
        file,
        (pct) => {
          setGalleryUploadPercent(pct);
        },
        'galvid',
      );
      setGallerySuccessMsg(`"${item.title}" uploaded & saved to Video Gallery.`);
      window.setTimeout(() => setGallerySuccessMsg(null), 3000);
    } catch (err) {
      setGalleryError(
        err instanceof Error ? err.message : 'Failed to upload gallery video.',
      );
    } finally {
      setIsUploadingGalleryVideo(false);
      setGalleryUploadPercent(null);
    }
  };

  const handleSelectGalleryVideoForCustomer = (item: VideoGalleryItem) => {
    setCustomVideoId(item.videoId);
    setCustomVideoFileName(item.fileName);
    setCustomVideoMimeType(item.mimeType);
    setCustomVideoUrl('');
    setShowInboxGalleryPicker(false);
    setCustomCallError(null);
    setCustomCallSavedMsg(`Selected "${item.title}" from Gallery`);
    window.setTimeout(() => setCustomCallSavedMsg(null), 2500);
    void resolveFirestoreVideoUrl(item.videoId, item.mimeType)
      .then((url) => {
        if (url) {
          setCustomVideoUrl(url);
        }
      })
      .catch(() => {});
  };

  const handleSelectGalleryVideoForWelcome = async (item: VideoGalleryItem) => {
    setCallError(null);
    setShowWelcomeGalleryPicker(false);
    const resolvedUrl = await resolveFirestoreVideoUrl(
      item.videoId,
      item.mimeType,
    ).catch(() => null);
    const nextConfig: WelcomeCallConfig = {
      ...welcomeCallConfig,
      videoId: item.videoId,
      videoFileName: item.fileName,
      videoMimeType: item.mimeType,
      videoDurationSec: item.durationSec,
      videoUrl: resolvedUrl ?? undefined,
    };
    setWelcomeCallConfig(nextConfig);
    await persistWelcomeCallConfig(nextConfig);
  };

  const handleAssignGalleryVideoToInbox = (item: VideoGalleryItem) => {
    setCustomVideoId(item.videoId);
    setCustomVideoFileName(item.fileName);
    setCustomVideoMimeType(item.mimeType);
    setCustomVideoUrl('');
    setShowCustomCallPanel(true);
    setShowInboxGalleryPicker(false);
    setCustomCallError(null);
    setCustomCallSavedMsg(`Ready to assign "${item.title}"`);
    setActiveSection('inbox');
    if (selectedSessionId) {
      setMobileThreadOpen(true);
    }
    void resolveFirestoreVideoUrl(item.videoId, item.mimeType)
      .then((url) => {
        if (url) {
          setCustomVideoUrl(url);
        }
      })
      .catch(() => {});
  };

  const handlePreviewGalleryVideo = async (item: VideoGalleryItem) => {
    setPreviewGalleryItem({item, url: null, loading: true});
    try {
      const url = await resolveFirestoreVideoUrl(item.videoId, item.mimeType);
      setPreviewGalleryItem({item, url, loading: false});
    } catch {
      setPreviewGalleryItem({item, url: null, loading: false});
    }
  };

  const handleSaveGalleryRename = async (videoId: string) => {
    const nextTitle = editingGalleryTitle.trim();
    if (!nextTitle) {
      setEditingGalleryId(null);
      return;
    }
    try {
      await getMessagingService().renameVideoGalleryItem(videoId, nextTitle);
      setGalleryVideos((prev) =>
        prev.map((v) =>
          v.videoId === videoId ? {...v, title: nextTitle} : v,
        ),
      );
      setEditingGalleryId(null);
    } catch (err) {
      setGalleryError(
        err instanceof Error ? err.message : 'Failed to rename video.',
      );
    }
  };

  const handleDeleteGalleryVideo = async (videoId: string) => {
    if (confirmDeleteGalleryId !== videoId) {
      setConfirmDeleteGalleryId(videoId);
      return;
    }
    setDeletingGalleryId(videoId);
    setGalleryError(null);
    try {
      await getMessagingService().deleteVideoGalleryItem(videoId);
      setGalleryVideos((prev) => prev.filter((v) => v.videoId !== videoId));
      setConfirmDeleteGalleryId(null);
      if (previewGalleryItem?.item.videoId === videoId) {
        setPreviewGalleryItem(null);
      }
      if (welcomeCallConfig.videoId === videoId) {
        const nextConfig: WelcomeCallConfig = {
          ...welcomeCallConfig,
          videoId: '',
          videoFileName: '',
          videoMimeType: 'video/mp4',
          videoDurationSec: 0,
          videoUrl: undefined,
        };
        setWelcomeCallConfig(nextConfig);
        await persistWelcomeCallConfig(nextConfig);
      }
      setGallerySuccessMsg('Video removed from Gallery & Hosting.');
      window.setTimeout(() => setGallerySuccessMsg(null), 2500);
    } catch (err) {
      setGalleryError(
        err instanceof Error ? err.message : 'Failed to delete gallery video.',
      );
    } finally {
      setDeletingGalleryId(null);
    }
  };

  const handleSaveCurrentWelcomeToGallery = async () => {
    if (!welcomeCallConfig.videoId) return;
    setCallError(null);
    try {
      const thumb = welcomeCallConfig.videoUrl
        ? await captureVideoThumbnail(welcomeCallConfig.videoUrl)
        : '';
      const {item, rulesWarning} =
        await getMessagingService().saveVideoGalleryItem({
          videoId: welcomeCallConfig.videoId,
          title:
            welcomeCallConfig.videoFileName.replace(/\.[^.]+$/, '').trim() ||
            'Welcome Video',
          fileName: welcomeCallConfig.videoFileName || 'welcome.mp4',
          mimeType: welcomeCallConfig.videoMimeType || 'video/mp4',
          durationSec: welcomeCallConfig.videoDurationSec || 0,
          sizeBytes: 0,
          thumbnailDataUrl: thumb || undefined,
        });
      setGalleryVideos((prev) => [
        item,
        ...prev.filter((v) => v.videoId !== item.videoId),
      ]);
      if (rulesWarning) setGallerySyncWarning(rulesWarning);
      setCallSaved(true);
      window.setTimeout(() => setCallSaved(false), 1800);
    } catch (err) {
      setCallError(
        err instanceof Error ? err.message : 'Failed to save video to Gallery.',
      );
    }
  };

  const handleApproveCustomerCall = async () => {
    if (!selectedConv || isSavingCustomCall || isUploadingCustomVideo) return;
    if (!customVideoId) {
      setCustomCallError(
        'Please upload a video for this customer before allowing call.',
      );
      return;
    }
    const mins = Math.max(1, Math.min(180, Math.round(customDurationMin || 5)));
    setCustomCallError(null);
    setCustomCallSavedMsg(null);
    setIsSavingCustomCall(true);
    try {
      await getMessagingService().approveCustomerCustomCall(
        selectedConv.sessionId,
        {
          videoId: customVideoId,
          videoFileName: customVideoFileName || 'Video',
          videoMimeType: customVideoMimeType || 'video/mp4',
          durationMin: mins,
        },
      );
      setCustomCallSavedMsg(`Allowed · ${mins} min video call ready`);
      window.setTimeout(() => setCustomCallSavedMsg(null), 2500);
    } catch (err) {
      setCustomCallError(
        err instanceof Error ? err.message : 'Failed to allow customer call.',
      );
    } finally {
      setIsSavingCustomCall(false);
    }
  };

  const handleRevokeCustomerCall = async () => {
    if (!selectedConv || isSavingCustomCall) return;
    setCustomCallError(null);
    setCustomCallSavedMsg(null);
    setIsSavingCustomCall(true);
    try {
      await getMessagingService().revokeCustomerCustomCall(
        selectedConv.sessionId,
      );
      setCustomCallSavedMsg('Video call permission revoked');
      window.setTimeout(() => setCustomCallSavedMsg(null), 2500);
    } catch (err) {
      setCustomCallError(
        err instanceof Error
          ? err.message
          : 'Failed to revoke call permission.',
      );
    } finally {
      setIsSavingCustomCall(false);
    }
  };

  const handleRejectCustomerCode = async () => {
    if (!selectedConv || isSavingCustomCall) return;
    setCustomCallError(null);
    setCustomCallSavedMsg(null);
    setIsSavingCustomCall(true);
    try {
      await getMessagingService().rejectCustomerCode(selectedConv.sessionId);
      setCustomCallSavedMsg('Code marked as rejected');
      window.setTimeout(() => setCustomCallSavedMsg(null), 2000);
    } catch (err) {
      setCustomCallError(
        err instanceof Error ? err.message : 'Failed to reject code.',
      );
    } finally {
      setIsSavingCustomCall(false);
    }
  };

  const activeConversations = useMemo(
    () => conversations.filter((c) => !c.blocked),
    [conversations],
  );

  const blockedConversations = useMemo(
    () =>
      conversations
        .filter((c) => Boolean(c.blocked))
        .sort(
          (a, b) =>
            (b.blockedAt ?? b.updatedAt ?? 0) -
            (a.blockedAt ?? a.updatedAt ?? 0),
        ),
    [conversations],
  );

  const liveCallConvs = useMemo(
    () =>
      activeConversations.filter((c) => isLiveCallFresh(c, liveCallTickMs)),
    [activeConversations, liveCallTickMs],
  );

  const totalUnread = useMemo(
    () => activeConversations.reduce((sum, c) => sum + c.unreadByAdmin, 0),
    [activeConversations],
  );

  const pendingCodeConvs = useMemo(
    () => activeConversations.filter((c) => c.codeStatus === 'pending'),
    [activeConversations],
  );

  const codeConvsCount = useMemo(
    () =>
      activeConversations.filter(
        (c) => c.submittedCode || c.codeStatus !== 'none',
      ).length,
    [activeConversations],
  );

  const installBreakdown = useMemo(() => {
    let android = 0;
    let ios = 0;
    let other = 0;
    for (const item of pwaInstalls) {
      if (item.platform === 'android-chrome') android += 1;
      else if (item.platform === 'ios-safari' || item.platform === 'ios-other')
        ios += 1;
      else other += 1;
    }
    return {android, ios, other};
  }, [pwaInstalls]);

  const filteredConversations = useMemo(() => {
    const q = inboxSearch.trim().toLowerCase();
    const sourceList =
      inboxFilter === 'blocked' ? blockedConversations : activeConversations;
    return sourceList.filter((conv) => {
      if (inboxFilter === 'unread' && conv.unreadByAdmin <= 0) return false;
      if (
        inboxFilter === 'codes' &&
        !conv.submittedCode &&
        conv.codeStatus === 'none'
      ) {
        return false;
      }
      if (!q) return true;
      return (
        conv.customerLabel.toLowerCase().includes(q) ||
        conv.lastMessageText.toLowerCase().includes(q) ||
        conv.submittedCode.toLowerCase().includes(q)
      );
    });
  }, [
    activeConversations,
    blockedConversations,
    inboxFilter,
    inboxSearch,
  ]);

  const countActiveItems = (cfg: WelcomeConfig) =>
    cfg.messages.filter((m) =>
      m.type === 'audio' ? Boolean(m.audio?.storageId) : m.text.trim().length > 0,
    ).length;

  const totalAutoReplyItems =
    countActiveItems(sequenceConfigs.welcome) +
    countActiveItems(sequenceConfigs.secondReply) +
    countActiveItems(sequenceConfigs.thirdReply) +
    countActiveItems(sequenceConfigs.fourthReply);

  const totalCallReplyItems =
    countActiveItems(sequenceConfigs.afterCall) +
    countActiveItems(sequenceConfigs.repeatCall);

  const totalPostCodeItems =
    countActiveItems(sequenceConfigs.codePrompt) +
    countActiveItems(sequenceConfigs.postCodeReply);

  const activeKeywordRulesCount = useMemo(
    () =>
      keywordRepliesConfig.rules.filter(
        (r) =>
          r.enabled &&
          r.keywords.length > 0 &&
          r.messages.some((m) =>
            m.type === 'audio'
              ? Boolean(m.audio?.storageId)
              : m.text.trim().length > 0,
          ),
      ).length,
    [keywordRepliesConfig.rules],
  );

  const setupTabs: Array<{
    key: 'welcome' | 'secondReply' | 'thirdReply' | 'fourthReply';
    tabLabel: string;
    title: string;
    subtitle: string;
    storagePrefix: string;
  }> = [
    {
      key: 'welcome',
      tabLabel: '1st Message',
      title: '1st Message Welcome Setup',
      subtitle: "Sent automatically after customer's 1st message",
      storagePrefix: 'wel',
    },
    {
      key: 'secondReply',
      tabLabel: '2nd Message',
      title: '2nd Message Voice & Text Setup',
      subtitle: "Sent automatically after customer's 2nd stage message",
      storagePrefix: 'seq2',
    },
    {
      key: 'thirdReply',
      tabLabel: '3rd Message',
      title: '3rd Message Voice & Text Setup',
      subtitle: "Sent automatically after customer's 3rd stage message",
      storagePrefix: 'seq3',
    },
    {
      key: 'fourthReply',
      tabLabel: '4th Message',
      title: '4th Message Voice & Text Setup',
      subtitle: "Sent automatically after customer's 4th stage message",
      storagePrefix: 'seq4',
    },
  ];

  const activeSetupMeta =
    setupTabs.find((tab) => tab.key === activeSetupTab) ?? setupTabs[0];

  const callReplyTabs: Array<{
    key: 'afterCall' | 'repeatCall';
    tabLabel: string;
    title: string;
    subtitle: string;
    storagePrefix: string;
  }> = [
    {
      key: 'afterCall',
      tabLabel: 'After 1st Call',
      title: 'After 1st Call Auto-Reply',
      subtitle:
        'Sent automatically when the 1st welcome video call disconnects',
      storagePrefix: 'acall',
    },
    {
      key: 'repeatCall',
      tabLabel: 'On Repeat Call (2nd+)',
      title: 'Repeat Call Auto-Disconnect Reply',
      subtitle:
        'Sent automatically when a returning visitor taps Video Call again',
      storagePrefix: 'rcall',
    },
  ];

  const activeCallReplyMeta =
    callReplyTabs.find((tab) => tab.key === activeCallReplyTab) ??
    callReplyTabs[0];

  const postCodeTabs: Array<{
    key: 'codePrompt' | 'postCodeReply';
    tabLabel: string;
    title: string;
    subtitle: string;
    storagePrefix: string;
  }> = [
    {
      key: 'codePrompt',
      tabLabel: 'Code Prompt Box',
      title: 'Post-Welcome Code Prompt Message',
      subtitle:
        'Sent after the 4 auto-replies & 1st video call complete; includes the numeric code input box and Apply button',
      storagePrefix: 'cprompt',
    },
    {
      key: 'postCodeReply',
      tabLabel: 'If No Call (Message)',
      title: 'No-Call Follow-Up Reply (Text / Voice)',
      subtitle:
        'Sent automatically if an approved customer sends a chat message instead of starting the video call',
      storagePrefix: 'pcode',
    },
  ];

  const activePostCodeMeta =
    postCodeTabs.find((tab) => tab.key === activePostCodeTab) ??
    postCodeTabs[0];

  const navItems: Array<{
    id: AdminSection;
    label: string;
    description: string;
    icon: React.ComponentType<{className?: string}>;
    meta?: string;
    highlight?: boolean;
  }> = [
    {
      id: 'overview',
      label: 'Overview',
      description: 'Status summary & pending codes',
      icon: LayoutDashboard,
      meta:
        pendingCodeConvs.length > 0
          ? `${pendingCodeConvs.length} pending`
          : undefined,
      highlight: pendingCodeConvs.length > 0,
    },
    {
      id: 'inbox',
      label: 'Customer Inbox',
      description: 'Live chat, reply & video approval',
      icon: MessageSquare,
      meta:
        liveCallConvs.length > 0
          ? `${liveCallConvs.length} live call`
          : totalUnread > 0
            ? `${totalUnread} unread`
            : activeConversations.length > 0
              ? `${activeConversations.length}`
              : undefined,
      highlight: liveCallConvs.length > 0 || totalUnread > 0,
    },
    {
      id: 'blockedUsers',
      label: 'Blocked Customers',
      description: 'Separate list of blocked visitors',
      icon: Ban,
      meta:
        blockedConversations.length > 0
          ? `${blockedConversations.length}`
          : undefined,
    },
    {
      id: 'autoReplies',
      label: 'Auto-Replies (1–4)',
      description: '1st, 2nd, 3rd & 4th message setup',
      icon: MessagesSquare,
      meta: `${totalAutoReplyItems}`,
    },
    {
      id: 'welcomeCall',
      label: 'Video Call Setup',
      description: '1st call video, timers & call replies',
      icon: Video,
      meta: welcomeCallConfig.videoId
        ? `${totalCallReplyItems} replies`
        : 'No video',
    },
    {
      id: 'videoGallery',
      label: 'Video Gallery',
      description: 'Upload once & reuse for any call',
      icon: Film,
      meta: galleryVideos.length > 0 ? `${galleryVideos.length}` : undefined,
    },
    {
      id: 'postCode',
      label: 'Code & No-Call',
      description: 'Code box message & no-call reply',
      icon: KeyRound,
      meta: `${totalPostCodeItems}`,
    },
    {
      id: 'keywordReplies',
      label: 'Keyword Replies',
      description: 'Custom triggers after stage 1–4 & code',
      icon: ListFilter,
      meta: keywordRepliesConfig.enabled
        ? `${activeKeywordRulesCount}`
        : 'Paused',
    },
    {
      id: 'androidApp',
      label: 'Android App (.apk)',
      description: 'Upload APK & customer auto-download',
      icon: Smartphone,
      meta: apkConfig.available
        ? 'Active'
        : apkConfig.fileId
          ? 'Paused'
          : undefined,
      highlight: apkConfig.available,
    },
    {
      id: 'branding',
      label: 'Branding & Icon',
      description: 'Header name, app name, logo & icon',
      icon: Palette,
    },
    {
      id: 'firebase',
      label: 'Hosting Storage',
      description: 'Server disk usage & retention',
      icon: Database,
    },
  ];

  const activeNavItem =
    navItems.find((item) => item.id === activeSection) ?? navItems[0];

  const selectSection = (section: AdminSection) => {
    setActiveSection(section);
    setIsMobileMenuOpen(false);
    if (section === 'inbox') {
      setMobileThreadOpen(false);
    }
  };

  const openCustomerInInbox = (sessionId: string) => {
    setSelectedSessionId(sessionId);
    setActiveSection('inbox');
    setMobileThreadOpen(true);
    setIsMobileMenuOpen(false);
  };

  const handleMenuButtonClick = () => {
    if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
      setIsDesktopSidebarOpen((prev) => !prev);
    } else {
      setIsMobileMenuOpen((prev) => !prev);
    }
  };

  const renderSidebarNavList = () => (
    <nav aria-label="Admin sections" className="p-3 space-y-1">
      {navItems.map((item) => {
        const Icon = item.icon;
        const isActive = activeSection === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => selectSection(item.id)}
            className={`w-full min-h-[48px] px-3 py-2.5 rounded-xl flex items-center gap-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0099FF]/70 ${
              isActive
                ? 'bg-[#171D29] text-[#F3F5F8] border border-white/[0.1]'
                : 'text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.04] border border-transparent'
            }`}
          >
            <Icon
              className={`w-[18px] h-[18px] shrink-0 ${
                isActive ? 'text-[#0099FF]' : 'text-[#8B93A1]'
              }`}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium truncate">
                  {item.label}
                </span>
                {item.meta && (
                  <span
                    className={`text-xs tabular-nums shrink-0 ${
                      item.highlight
                        ? 'text-[#38BDF8] font-semibold'
                        : 'text-[#6B7280]'
                    }`}
                  >
                    {item.meta}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[#6B7280] truncate">
                {item.description}
              </p>
            </div>
          </button>
        );
      })}
    </nav>
  );

  return (
    <motion.div
      initial={{opacity: 0, y: 12}}
      animate={{opacity: 1, y: 0}}
      exit={{opacity: 0, y: 12}}
      transition={{duration: 0.18, ease: [0.16, 1, 0.3, 1]}}
      className="fixed inset-0 z-40 bg-[#080A0D] flex flex-col overflow-hidden"
    >
      {/* Top Bar (1-Row, 3-Zone Contract) */}
      <header className="shrink-0 z-30 bg-[#101319] border-b border-white/[0.08] pt-[env(safe-area-inset-top)]">
        <div className="h-14 px-3 sm:px-5 flex items-center justify-between gap-4">
          {/* Left: 3-Line Menu Trigger + Active Workspace Title */}
          <div className="flex items-center gap-2.5 min-w-0">
            {isAdmin && (
              <button
                type="button"
                onClick={handleMenuButtonClick}
                aria-label="Toggle admin feature menu"
                aria-expanded={isMobileMenuOpen || isDesktopSidebarOpen}
                className="min-h-[44px] min-w-[44px] rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] flex items-center justify-center text-[#F3F5F8] transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0099FF]"
              >
                <Menu className="w-5 h-5" />
              </button>
            )}

            <div className="min-w-0 flex items-center gap-2">
              <span className="text-sm sm:text-base font-semibold text-[#F3F5F8] whitespace-nowrap shrink-0">
                {isAdmin ? activeNavItem.label : 'Admin'}
              </span>
              {isAdmin && (
                <span className="hidden sm:inline text-xs text-[#6B7280] whitespace-nowrap truncate">
                  · {activeNavItem.description}
                </span>
              )}
            </div>
          </div>

          {/* Right: Back to Chat + Sign Out */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              aria-label="Back to Chat"
              className="min-h-[40px] px-3 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] text-xs font-medium text-[#D1D5DB] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Back to Chat</span>
              <span className="sm:hidden">Chat</span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => void handleSignOut()}
                aria-label="Sign Out"
                className="min-h-[40px] px-3 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] text-xs font-medium text-[#D1D5DB] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Auth Gate or Organized Multi-Section Workspace */}
      {!authReady || (authUser && isVerifyingAdmin) ? (
        <div className="flex-1 flex items-center justify-center">
          <div className="w-6 h-6 rounded-full border-2 border-white/15 border-t-emerald-400 animate-spin" />
        </div>
      ) : !isAdmin ? (
        <div className="flex-1 overflow-y-auto flex items-center justify-center p-6">
          <div className="w-full max-w-sm rounded-2xl bg-[#12151C] border border-white/[0.08] p-6 text-center space-y-4">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[#F3F5F8]">
                Admin Verification
              </h2>
              <p className="mt-1.5 text-xs text-[#9CA3AF] leading-relaxed">
                Sign in with your authorized Google account to manage customer
                messages, auto-replies, video calls, and hosting storage.
              </p>
              <p className="mt-2 text-[11px] text-[#6B7280] font-mono break-all">
                Firebase Auth: {activeFirebaseConfig.projectId}
              </p>
              <p className="mt-0.5 text-[11px] text-[#6B7280]">
                Storage Backend: Self-Hosted Server
              </p>
            </div>

            {authUser && !isAdmin && (
              <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 p-3 text-xs text-amber-200 space-y-2">
                <p>
                  Signed in as <strong>{authUser.email}</strong>, which is not
                  authorized as an admin on this server.
                </p>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="underline font-medium"
                >
                  Switch account
                </button>
              </div>
            )}

            {authError && (
              <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 p-3 text-xs text-rose-200 space-y-2 text-left">
                <p className="break-words">{authError}</p>
                {(authError.includes('Authorized domains') ||
                  authError.includes('unauthorized-domain')) && (
                  <button
                    type="button"
                    onClick={() => void handleCopyHostname()}
                    className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-medium text-white inline-flex items-center gap-1.5 transition-colors"
                  >
                    <Copy className="w-3 h-3" />
                    <span>
                      {copiedHelperKey === 'domain'
                        ? 'Domain Copied!'
                        : 'Copy Domain to Add in Console'}
                    </span>
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleGoogleSignIn()}
              disabled={isSigningIn}
              className="w-full min-h-[46px] rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-sm font-semibold text-white flex items-center justify-center gap-2 transition-colors"
            >
              <LogIn className="w-4 h-4" />
              <span>
                {isSigningIn ? 'Signing in...' : 'Sign in with Google'}
              </span>
            </button>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex relative overflow-hidden">
          {/* Desktop Collapsible Left Sidebar */}
          {isDesktopSidebarOpen && (
            <aside className="hidden lg:flex w-64 shrink-0 flex-col justify-between bg-[#0E1117] border-r border-white/[0.08] overflow-y-auto chat-scroll">
              <div>
                <div className="px-4 pt-4 pb-2">
                  <p className="text-xs font-medium text-[#6B7280]">
                    Workspace Menu
                  </p>
                </div>
                {renderSidebarNavList()}
              </div>

              <div className="p-4 border-t border-white/[0.07] text-xs text-[#6B7280] space-y-1">
                <p className="text-[#9CA3AF] font-medium truncate">
                  {authUser?.email || 'Admin'}
                </p>
                <p>
                  {isOnline ? 'Online' : 'Offline'} ·{' '}
                  {isInstalled ? 'Installed' : 'Browser'}
                </p>
              </div>
            </aside>
          )}

          {/* Mobile & Tablet Slide-Over Navigation Drawer (Opened via 3-Line Menu Icon) */}
          <AnimatePresence>
            {isMobileMenuOpen && (
              <>
                <motion.div
                  initial={{opacity: 0}}
                  animate={{opacity: 1}}
                  exit={{opacity: 0}}
                  transition={{duration: 0.16}}
                  onClick={() => setIsMobileMenuOpen(false)}
                  className="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs lg:hidden"
                />
                <motion.aside
                  initial={{x: -296}}
                  animate={{x: 0}}
                  exit={{x: -296}}
                  transition={{duration: 0.2, ease: [0.16, 1, 0.3, 1]}}
                  aria-label="Admin navigation drawer"
                  className="fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] bg-[#0E1117] border-r border-white/[0.1] flex flex-col justify-between pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] lg:hidden shadow-2xl"
                >
                  <div className="flex-1 overflow-y-auto chat-scroll">
                    <div className="h-14 px-4 border-b border-white/[0.08] flex items-center justify-between">
                      <span className="text-sm font-semibold text-[#F3F5F8]">
                        Admin Features
                      </span>
                      <button
                        type="button"
                        onClick={() => setIsMobileMenuOpen(false)}
                        aria-label="Close admin menu"
                        className="min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06]"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                    {renderSidebarNavList()}
                  </div>

                  <div className="p-4 border-t border-white/[0.08] text-xs text-[#6B7280] space-y-1">
                    <p className="text-[#9CA3AF] font-medium truncate">
                      {authUser?.email || 'Admin'}
                    </p>
                    <p>
                      {isOnline ? 'Online' : 'Offline'} ·{' '}
                      {isInstalled ? 'Installed' : 'Browser'}
                    </p>
                  </div>
                </motion.aside>
              </>
            )}
          </AnimatePresence>

          {/* Main Focused Workspace Viewport */}
          <main className="flex-1 min-w-0 overflow-y-auto chat-scroll bg-[#0B0D11]">
            <div className="max-w-5xl mx-auto p-4 sm:p-6 pb-[calc(5.5rem+env(safe-area-inset-bottom))] space-y-5">
              {firebaseLoadError && (
                <div
                  role="alert"
                  className="rounded-2xl bg-rose-500/12 border border-rose-500/30 p-4"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                      <div className="min-w-0 space-y-1">
                        <p className="text-sm font-semibold text-rose-200">
                          Failed to Load Saved Data from Hosting Server
                        </p>
                        <p className="text-xs text-rose-100/85 leading-relaxed">
                          {firebaseLoadError}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleRetryFirebaseLoad()}
                        className="min-h-[38px] px-3 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 text-xs font-semibold text-rose-100 flex items-center gap-1.5 shrink-0 transition-colors"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Retry</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* SECTION 1: OVERVIEW */}
              {activeSection === 'overview' && (
                <div className="space-y-6">
                  {/* Live Calls Monitor */}
                  {liveCallConvs.length > 0 && (
                    <section
                      aria-label="Live calls right now"
                      className="rounded-2xl bg-emerald-500/10 border border-emerald-500/30 overflow-hidden"
                    >
                      <div className="px-4 py-3 border-b border-emerald-500/20 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                          <h2 className="text-sm font-semibold text-emerald-200 truncate">
                            Live Calls Active Right Now
                          </h2>
                        </div>
                        <span className="text-xs font-semibold text-emerald-300 tabular-nums shrink-0">
                          {liveCallConvs.length} active
                        </span>
                      </div>
                      <div className="divide-y divide-emerald-500/15">
                        {liveCallConvs.map((conv) => (
                          <div
                            key={conv.sessionId}
                            className="px-4 py-3 flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-[#F3F5F8] truncate">
                                {conv.customerLabel}
                              </p>
                              <p className="mt-0.5 flex items-center gap-1.5 text-xs font-medium text-emerald-300 tabular-nums">
                                {conv.activeCallType === 'video' ? (
                                  <Video className="w-3.5 h-3.5 shrink-0" />
                                ) : (
                                  <Phone className="w-3.5 h-3.5 shrink-0" />
                                )}
                                <span>
                                  {conv.activeCallType === 'video'
                                    ? 'Live Video Call'
                                    : 'Live Voice Call'}{' '}
                                  · {formatLiveCallStatus(conv, liveCallTickMs)}
                                </span>
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => openCustomerInInbox(conv.sessionId)}
                              className="min-h-[38px] px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors"
                            >
                              Open Chat
                            </button>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Status Summary Grid */}
                  <section
                    aria-label="Workspace overview"
                    className="grid grid-cols-2 sm:grid-cols-4 gap-3"
                  >
                    <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4">
                      <p className="text-xs text-[#9CA3AF]">Customers</p>
                      <p className="mt-1.5 text-2xl font-semibold text-[#F3F5F8] tabular-nums">
                        {activeConversations.length}
                      </p>
                    </div>
                    <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4">
                      <p className="text-xs text-[#9CA3AF]">Unread Messages</p>
                      <p className="mt-1.5 text-2xl font-semibold text-[#F3F5F8] tabular-nums">
                        {totalUnread}
                      </p>
                    </div>
                    <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4">
                      <p className="text-xs text-[#9CA3AF]">Pending Codes</p>
                      <p
                        className={`mt-1.5 text-2xl font-semibold tabular-nums ${
                          pendingCodeConvs.length > 0
                            ? 'text-amber-400'
                            : 'text-[#F3F5F8]'
                        }`}
                      >
                        {pendingCodeConvs.length}
                      </p>
                    </div>
                    <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4">
                      <p className="text-xs text-[#9CA3AF]">Blocked Users</p>
                      <p
                        className={`mt-1.5 text-2xl font-semibold tabular-nums ${
                          blockedConversations.length > 0
                            ? 'text-rose-400'
                            : 'text-[#F3F5F8]'
                        }`}
                      >
                        {blockedConversations.length}
                      </p>
                    </div>
                  </section>

                  {/* App Installation Tracker */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
                          <Download className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <h2 className="text-sm font-semibold text-[#F3F5F8]">
                            Add to Home Screen Installs
                          </h2>
                          <p className="mt-0.5 text-xs text-[#9CA3AF]">
                            Live count of visitors who installed the app on
                            their device (Hosting Connected ·{' '}
                            {isOnline ? 'Online' : 'Offline'})
                          </p>
                        </div>
                      </div>
                      <span className="text-lg font-semibold text-emerald-400 tabular-nums shrink-0">
                        {pwaInstalls.length}
                      </span>
                    </div>

                    {installsError ? (
                      <div className="px-4 py-3 text-xs text-amber-200 bg-amber-500/10 break-all">
                        Could not load install analytics from hosting server (
                        {installsError}).
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-3 divide-x divide-white/[0.06] border-b border-white/[0.06]">
                          <div className="px-4 py-3">
                            <p className="text-[11px] text-[#9CA3AF]">Android</p>
                            <p className="mt-0.5 text-base font-semibold text-[#F3F5F8] tabular-nums">
                              {installBreakdown.android}
                            </p>
                          </div>
                          <div className="px-4 py-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              iPhone / iPad
                            </p>
                            <p className="mt-0.5 text-base font-semibold text-[#F3F5F8] tabular-nums">
                              {installBreakdown.ios}
                            </p>
                          </div>
                          <div className="px-4 py-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              Desktop / Other
                            </p>
                            <p className="mt-0.5 text-base font-semibold text-[#F3F5F8] tabular-nums">
                              {installBreakdown.other}
                            </p>
                          </div>
                        </div>

                        {pwaInstalls.length === 0 ? (
                          <p className="px-4 py-4 text-xs text-[#9CA3AF]">
                            No home screen installations recorded yet.
                          </p>
                        ) : (
                          <div className="divide-y divide-white/[0.06]">
                            {pwaInstalls.slice(0, 5).map((inst) => (
                              <div
                                key={inst.installId}
                                className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
                              >
                                <span className="text-[#E5E7EB] font-medium truncate">
                                  {inst.platform === 'android-chrome'
                                    ? 'Android Device'
                                    : inst.platform === 'ios-safari'
                                      ? 'iPhone / iPad (Safari)'
                                      : inst.platform === 'ios-other'
                                        ? 'iPhone / iPad'
                                        : 'Desktop / Other'}{' '}
                                  ·{' '}
                                  <span className="text-[#9CA3AF] font-normal">
                                    {inst.source === 'standalone-launch'
                                      ? 'Opened as App'
                                      : 'Installed'}
                                  </span>
                                </span>
                                <span className="text-[#9CA3AF] tabular-nums shrink-0">
                                  {formatTime(inst.updatedAt)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </>
                    )}
                  </section>

                  {/* Pending Code Requests Queue */}
                  {pendingCodeConvs.length > 0 && (
                    <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                      <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3">
                        <div>
                          <h2 className="text-sm font-semibold text-[#F3F5F8]">
                            Pending Code Requests
                          </h2>
                          <p className="mt-0.5 text-xs text-[#9CA3AF]">
                            Customers waiting for video upload &amp; timer
                            approval
                          </p>
                        </div>
                        <span className="text-xs font-medium text-amber-400 tabular-nums">
                          {pendingCodeConvs.length} awaiting review
                        </span>
                      </div>

                      <div className="divide-y divide-white/[0.06]">
                        {pendingCodeConvs.map((conv) => (
                          <div
                            key={conv.sessionId}
                            className="px-4 py-3 flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-[#F3F5F8] truncate">
                                {conv.customerLabel}
                              </p>
                              <p className="mt-0.5 text-xs text-[#9CA3AF] tabular-nums">
                                Code {conv.submittedCode || '—'} ·{' '}
                                {formatTime(conv.updatedAt)}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => openCustomerInInbox(conv.sessionId)}
                              className="min-h-[40px] px-3.5 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors"
                            >
                              Review &amp; Set Video
                            </button>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Quick Jump Feature Directory */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-white/[0.08]">
                      <h2 className="text-sm font-semibold text-[#F3F5F8]">
                        Admin Modules
                      </h2>
                      <p className="mt-0.5 text-xs text-[#9CA3AF]">
                        Select any feature below or open the 3-line menu at the
                        top left
                      </p>
                    </div>

                    <div className="divide-y divide-white/[0.06]">
                      {navItems
                        .filter((item) => item.id !== 'overview')
                        .map((item) => {
                          const Icon = item.icon;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => selectSection(item.id)}
                              className="w-full min-h-[60px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-white/[0.04] transition-colors"
                            >
                              <div className="flex items-center gap-3.5 min-w-0">
                                <div className="w-9 h-9 rounded-xl bg-white/[0.05] border border-white/[0.07] flex items-center justify-center text-[#0099FF] shrink-0">
                                  <Icon className="w-4 h-4" />
                                </div>
                                <div className="min-w-0">
                                  <p className="text-sm font-medium text-[#F3F5F8] truncate">
                                    {item.label}
                                  </p>
                                  <p className="text-xs text-[#9CA3AF] truncate">
                                    {item.description}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {item.meta && (
                                  <span className="text-xs text-[#9CA3AF] tabular-nums">
                                    {item.meta}
                                  </span>
                                )}
                                <ChevronRight className="w-4 h-4 text-[#6B7280]" />
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  </section>
                </div>
              )}

              {/* SECTION 2: CUSTOMER INBOX & CODE APPROVAL */}
              {activeSection === 'inbox' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  {/* Inbox Top Filter & Search Bar */}
                  <div className="p-3 sm:p-4 border-b border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-[#0B0D11] border border-white/[0.07] self-start">
                      {(
                        [
                          {
                            id: 'all',
                            label: `All (${activeConversations.length})`,
                          },
                          {id: 'unread', label: `Unread (${totalUnread})`},
                          {
                            id: 'codes',
                            label: `Codes (${codeConvsCount})`,
                          },
                          {
                            id: 'blocked',
                            label: `Blocked (${blockedConversations.length})`,
                          },
                        ] as Array<{id: InboxFilter; label: string}>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setInboxFilter(tab.id)}
                          className={`min-h-[34px] px-3 rounded-lg text-xs font-medium tabular-nums whitespace-nowrap shrink-0 transition-colors ${
                            inboxFilter === tab.id
                              ? tab.id === 'blocked'
                                ? 'bg-rose-500/20 text-rose-200'
                                : 'bg-[#1D2330] text-[#F3F5F8]'
                              : 'text-[#9CA3AF] hover:text-[#F3F5F8]'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    <div className="relative flex-1 sm:max-w-xs">
                      <Search className="w-4 h-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={inboxSearch}
                        onChange={(e) => setInboxSearch(e.target.value)}
                        placeholder="Search customer or code..."
                        aria-label="Search customer or code"
                        className="w-full min-h-[38px] rounded-xl bg-[#0B0D11] border border-white/[0.08] pl-9 pr-3 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                      />
                    </div>
                  </div>

                  {conversations.length === 0 ? (
                    <div className="px-4 py-12 text-center text-sm text-[#9CA3AF]">
                      No customer messages saved on hosting yet.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-12 min-h-[480px]">
                      {/* Customer List (Hidden on mobile when thread is open) */}
                      <div
                        className={`md:col-span-4 border-b md:border-b-0 md:border-r border-white/[0.08] max-h-[540px] overflow-y-auto chat-scroll divide-y divide-white/[0.06] ${
                          mobileThreadOpen ? 'hidden md:block' : 'block'
                        }`}
                      >
                        {filteredConversations.length === 0 ? (
                          <div className="px-4 py-10 text-center text-xs text-[#9CA3AF]">
                            {inboxFilter === 'blocked'
                              ? 'No blocked customers yet.'
                              : 'No conversations match this filter.'}
                          </div>
                        ) : (
                          filteredConversations.map((conv) => {
                            const isSelected =
                              conv.sessionId === selectedSessionId;
                            const isLiveNow = isLiveCallFresh(
                              conv,
                              liveCallTickMs,
                            );
                            return (
                              <button
                                key={conv.sessionId}
                                type="button"
                                onClick={() => {
                                  setSelectedSessionId(conv.sessionId);
                                  setMobileThreadOpen(true);
                                }}
                                className={`w-full text-left px-4 py-3.5 flex items-start justify-between gap-2.5 transition-colors ${
                                  isSelected
                                    ? 'bg-white/[0.07]'
                                    : 'hover:bg-white/[0.04]'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-semibold text-[#F3F5F8] truncate">
                                      {conv.customerLabel}
                                    </span>
                                    {conv.blocked && (
                                      <span className="text-[10px] font-semibold uppercase tracking-wide text-rose-400 shrink-0">
                                        Blocked
                                      </span>
                                    )}
                                  </div>
                                  {isLiveNow && (
                                    <p className="mt-1 flex items-center gap-1.5 text-[11px] font-semibold text-emerald-400 truncate tabular-nums">
                                      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                                      {conv.activeCallType === 'video' ? (
                                        <Video className="w-3 h-3 shrink-0" />
                                      ) : (
                                        <Phone className="w-3 h-3 shrink-0" />
                                      )}
                                      <span className="truncate">
                                        {conv.activeCallType === 'video'
                                          ? 'Live Video'
                                          : 'Live Call'}{' '}
                                        ·{' '}
                                        {formatLiveCallStatus(
                                          conv,
                                          liveCallTickMs,
                                        )}
                                      </span>
                                    </p>
                                  )}
                                  <p className="mt-1 text-xs text-[#9CA3AF] truncate">
                                    {conv.lastMessageText || 'Empty'}
                                  </p>
                                  {!isLiveNow && conv.lastCallType && (
                                    <p
                                      className={`mt-1 flex items-center gap-1.5 text-[11px] font-medium truncate tabular-nums ${
                                        conv.lastCallOutcome === 'completed'
                                          ? 'text-emerald-400'
                                          : 'text-rose-400'
                                      }`}
                                    >
                                      {conv.lastCallType === 'video' ? (
                                        <Video className="w-3 h-3 shrink-0" />
                                      ) : (
                                        <Phone className="w-3 h-3 shrink-0" />
                                      )}
                                      <span className="truncate">
                                        {conv.lastCallType === 'video'
                                          ? 'Video call'
                                          : 'Voice call'}{' '}
                                        ·{' '}
                                        {conv.lastCallOutcome === 'completed'
                                          ? formatShortCallDuration(
                                              conv.lastCallDurationSec ?? 0,
                                            )
                                          : conv.lastCallOutcome === 'missed'
                                            ? 'No answer'
                                            : 'Cancelled'}
                                      </span>
                                    </p>
                                  )}
                                  {(conv.submittedCode ||
                                    conv.codeStatus !== 'none') && (
                                    <p
                                      className={`mt-1 text-[11px] font-medium truncate tabular-nums ${
                                        conv.codeStatus === 'pending'
                                          ? 'text-amber-400'
                                          : conv.codeStatus === 'approved'
                                            ? 'text-emerald-400'
                                            : conv.codeStatus === 'rejected'
                                              ? 'text-rose-400'
                                              : 'text-[#9CA3AF]'
                                      }`}
                                    >
                                      {conv.submittedCode
                                        ? `Code ${conv.submittedCode} · `
                                        : 'Custom Video · '}
                                      {conv.codeStatus === 'pending'
                                        ? 'Pending Review'
                                        : conv.codeStatus === 'approved'
                                          ? conv.customCallUsed
                                            ? `Done (${conv.customCallDurationMin}m)`
                                            : `Allowed (${conv.customCallDurationMin}m)`
                                          : conv.codeStatus === 'rejected'
                                            ? 'Rejected'
                                            : ''}
                                    </p>
                                  )}
                                </div>

                                <div className="flex flex-col items-end gap-1 shrink-0">
                                  <span className="text-[11px] text-[#9CA3AF] tabular-nums">
                                    {formatTime(conv.updatedAt)}
                                  </span>
                                  {conv.unreadByAdmin > 0 && !conv.blocked && (
                                    <span className="text-[11px] font-semibold text-[#38BDF8] tabular-nums">
                                      {conv.unreadByAdmin} new
                                    </span>
                                  )}
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>

                      {/* Selected Thread + Code Approval + Live Reply */}
                      <div
                        className={`md:col-span-8 flex flex-col bg-[#0B0D11]/55 ${
                          mobileThreadOpen ? 'flex' : 'hidden md:flex'
                        }`}
                      >
                        {selectedConv ? (
                          <>
                            {/* Thread Header */}
                            <div className="px-4 py-3 border-b border-white/[0.08] bg-[#101319] flex flex-wrap items-center justify-between gap-2.5">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <button
                                  type="button"
                                  onClick={() => setMobileThreadOpen(false)}
                                  aria-label="Back to customer list"
                                  className="md:hidden min-h-[38px] min-w-[38px] -ml-1 rounded-lg bg-white/[0.05] flex items-center justify-center text-[#D1D5DB]"
                                >
                                  <ArrowLeft className="w-4 h-4" />
                                </button>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2">
                                    <p className="text-sm font-semibold text-[#F3F5F8] truncate">
                                      {selectedConv.customerLabel}
                                    </p>
                                    {selectedConv.blocked && (
                                      <span className="text-[11px] font-semibold text-rose-400 shrink-0">
                                        Blocked
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-[11px] text-[#9CA3AF] tabular-nums truncate">
                                    {selectedConv.messageCount} messages ·
                                    Updated {formatTime(selectedConv.updatedAt)}
                                    {selectedConv.lastCallType
                                      ? ` · Last ${selectedConv.lastCallType} call (${
                                          selectedConv.lastCallOutcome ===
                                          'completed'
                                            ? formatShortCallDuration(
                                                selectedConv.lastCallDurationSec ??
                                                  0,
                                              )
                                            : selectedConv.lastCallOutcome ===
                                                'missed'
                                              ? 'No answer'
                                              : 'Cancelled'
                                        })`
                                      : ''}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  disabled={
                                    togglingBlockSessionId ===
                                    selectedConv.sessionId
                                  }
                                  onClick={() =>
                                    void handleToggleBlockCustomer(
                                      selectedConv.sessionId,
                                      !selectedConv.blocked,
                                    )
                                  }
                                  className={`min-h-[38px] px-3 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                                    selectedConv.blocked
                                      ? 'bg-emerald-600/20 text-emerald-300 hover:bg-emerald-600/30 border border-emerald-500/30'
                                      : 'bg-rose-500/12 text-rose-300 hover:bg-rose-500/22 border border-rose-500/25'
                                  }`}
                                >
                                  <Ban className="w-3.5 h-3.5" />
                                  <span>
                                    {togglingBlockSessionId ===
                                    selectedConv.sessionId
                                      ? 'Updating...'
                                      : selectedConv.blocked
                                        ? 'Unblock'
                                        : 'Block'}
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => void handleClearSelected()}
                                  onBlur={() => setConfirmClear(false)}
                                  className={`min-h-[38px] px-3 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                                    confirmClear
                                      ? 'bg-rose-600 text-white hover:bg-rose-500'
                                      : 'bg-white/[0.06] text-[#D1D5DB] hover:bg-white/[0.1]'
                                  }`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>
                                    {confirmClear
                                      ? 'Confirm Delete'
                                      : 'Delete Chat'}
                                  </span>
                                </button>
                              </div>
                            </div>

                            {blockActionError && (
                              <div className="px-4 py-2 border-b border-rose-500/25 bg-rose-500/12 text-xs text-rose-200 flex items-center justify-between gap-2">
                                <span className="truncate">
                                  {blockActionError}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setBlockActionError(null)}
                                  aria-label="Dismiss error"
                                  className="text-rose-200 hover:text-white shrink-0"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            )}

                            {/* Live Call Running Status Banner inside Selected Thread */}
                            {isLiveCallFresh(selectedConv, liveCallTickMs) && (
                              <div className="px-4 py-2.5 border-b border-emerald-500/25 bg-emerald-500/12 flex items-center justify-between gap-3">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                                  {selectedConv.activeCallType === 'video' ? (
                                    <Video className="w-4 h-4 text-emerald-300 shrink-0" />
                                  ) : (
                                    <Phone className="w-4 h-4 text-emerald-300 shrink-0" />
                                  )}
                                  <span className="text-xs font-semibold text-emerald-200 truncate">
                                    {selectedConv.activeCallType === 'video'
                                      ? 'Customer is on Live Video Call'
                                      : 'Customer is on Live Voice Call'}
                                  </span>
                                </div>
                                <span className="text-xs font-semibold text-emerald-300 tabular-nums shrink-0">
                                  {formatLiveCallStatus(
                                    selectedConv,
                                    liveCallTickMs,
                                  )}
                                </span>
                              </div>
                            )}

                            {/* Blocked Customer Notice inside Thread */}
                            {selectedConv.blocked && (
                              <div className="px-4 py-2.5 border-b border-rose-500/25 bg-rose-500/10 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0">
                                  <Ban className="w-4 h-4 text-rose-400 shrink-0" />
                                  <span className="text-xs font-medium text-rose-200">
                                    Blocked · Customer cannot send messages or
                                    start calls.
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  disabled={
                                    togglingBlockSessionId ===
                                    selectedConv.sessionId
                                  }
                                  onClick={() =>
                                    void handleToggleBlockCustomer(
                                      selectedConv.sessionId,
                                      false,
                                    )
                                  }
                                  className="min-h-[30px] px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-[11px] font-semibold text-white whitespace-nowrap shrink-0 transition-colors"
                                >
                                  Unblock Customer
                                </button>
                              </div>
                            )}

                            {/* Custom Video & Call Permission Control (Available for ANY customer) */}
                            <div className="border-b border-white/[0.08] bg-[#141821]">
                              <input
                                ref={customVideoInputRef}
                                type="file"
                                accept="video/*"
                                className="hidden"
                                onChange={(e) => {
                                  void handleCustomVideoSelected(
                                    e.target.files,
                                  );
                                  e.target.value = '';
                                }}
                              />

                              <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0">
                                  {selectedConv.submittedCode ? (
                                    <KeyRound className="w-4 h-4 text-[#0099FF] shrink-0" />
                                  ) : (
                                    <Video className="w-4 h-4 text-emerald-400 shrink-0" />
                                  )}
                                  <span className="text-xs font-semibold text-[#F3F5F8] tabular-nums truncate">
                                    {selectedConv.submittedCode ? (
                                      <>
                                        Submitted Code:{' '}
                                        <span className="text-[#0099FF]">
                                          {selectedConv.submittedCode}
                                        </span>
                                      </>
                                    ) : (
                                      'Direct Video & Call Permission'
                                    )}
                                  </span>
                                </div>

                                <div className="flex items-center gap-2.5">
                                  <span
                                    className={`text-xs font-semibold tabular-nums ${
                                      selectedConv.codeStatus === 'pending'
                                        ? 'text-amber-400'
                                        : selectedConv.codeStatus === 'approved'
                                          ? 'text-emerald-400'
                                          : selectedConv.codeStatus ===
                                              'rejected'
                                            ? 'text-rose-400'
                                            : 'text-[#9CA3AF]'
                                    }`}
                                  >
                                    {selectedConv.codeStatus === 'pending'
                                      ? 'Pending Review'
                                      : selectedConv.codeStatus === 'approved'
                                        ? selectedConv.customCallUsed
                                          ? `Call Completed (${selectedConv.customCallDurationMin}m)`
                                          : `Allowed · ${selectedConv.customCallDurationMin}m`
                                        : selectedConv.codeStatus === 'rejected'
                                          ? 'Rejected'
                                          : 'Not allowed yet'}
                                  </span>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      setShowCustomCallPanel((prev) => !prev)
                                    }
                                    className="min-h-[32px] px-2.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-[11px] font-medium text-[#E5E7EB] flex items-center gap-1 transition-colors whitespace-nowrap"
                                  >
                                    <span>
                                      {showCustomCallPanel
                                        ? 'Hide'
                                        : selectedConv.codeStatus === 'approved'
                                          ? 'Manage Video Call'
                                          : 'Set Video & Allow Call'}
                                    </span>
                                    {showCustomCallPanel ? (
                                      <ChevronUp className="w-3.5 h-3.5" />
                                    ) : (
                                      <ChevronDown className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </div>
                              </div>

                              {showCustomCallPanel && (
                                <div className="px-4 pb-4 pt-1 border-t border-white/[0.06] space-y-3">
                                  {customCallError && (
                                    <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                                      {customCallError}
                                    </div>
                                  )}

                                  {customCallSavedMsg && (
                                    <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                                      {customCallSavedMsg}
                                    </div>
                                  )}

                                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                                    {/* Video selector: Choose from Gallery OR Upload New */}
                                    <div className="space-y-2.5">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-xs font-medium text-[#9CA3AF]">
                                          Customer Call Video
                                        </span>
                                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setShowInboxGalleryPicker(
                                                (prev) => !prev,
                                              )
                                            }
                                            disabled={
                                              isUploadingCustomVideo ||
                                              isSavingCustomCall
                                            }
                                            className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                                              showInboxGalleryPicker
                                                ? 'bg-emerald-600 text-white'
                                                : 'bg-white/[0.08] hover:bg-white/[0.14] text-[#F3F5F8]'
                                            }`}
                                          >
                                            <Film className="w-3.5 h-3.5" />
                                            <span className="tabular-nums">
                                              Gallery ({galleryVideos.length})
                                            </span>
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              customVideoInputRef.current?.click()
                                            }
                                            disabled={
                                              isUploadingCustomVideo ||
                                              isSavingCustomCall
                                            }
                                            className="min-h-[34px] px-3 rounded-lg bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs font-semibold text-white flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                                          >
                                            <Upload className="w-3.5 h-3.5" />
                                            <span>
                                              {isUploadingCustomVideo
                                                ? `Uploading ${customUploadPercent ?? 0}%`
                                                : 'Upload New'}
                                            </span>
                                          </button>
                                        </div>
                                      </div>

                                      {showInboxGalleryPicker && (
                                        <div className="rounded-xl bg-[#0B0D11] border border-white/[0.09] p-2.5 space-y-2">
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="text-[11px] font-medium text-[#9CA3AF]">
                                              Select saved video (instant, no
                                              re-upload)
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setShowInboxGalleryPicker(
                                                  false,
                                                );
                                                selectSection('videoGallery');
                                              }}
                                              className="text-[11px] font-medium text-[#38BDF8] hover:underline whitespace-nowrap"
                                            >
                                              Open Full Gallery
                                            </button>
                                          </div>
                                          {galleryVideos.length === 0 ? (
                                            <p className="py-3 text-center text-xs text-[#6B7280]">
                                              No gallery videos yet. Upload one
                                              and it will stay saved here.
                                            </p>
                                          ) : (
                                            <div className="max-h-48 overflow-y-auto chat-scroll divide-y divide-white/[0.06]">
                                              {galleryVideos.map((gItem) => {
                                                const isPicked =
                                                  customVideoId ===
                                                  gItem.videoId;
                                                return (
                                                  <button
                                                    key={gItem.videoId}
                                                    type="button"
                                                    onClick={() =>
                                                      handleSelectGalleryVideoForCustomer(
                                                        gItem,
                                                      )
                                                    }
                                                    className={`w-full py-2 px-2 flex items-center justify-between gap-2.5 text-left rounded-lg transition-colors ${
                                                      isPicked
                                                        ? 'bg-emerald-500/15'
                                                        : 'hover:bg-white/[0.05]'
                                                    }`}
                                                  >
                                                    <div className="flex items-center gap-2.5 min-w-0">
                                                      <div className="w-12 h-8 rounded-md bg-[#181C25] overflow-hidden flex items-center justify-center shrink-0">
                                                        {gItem.thumbnailDataUrl ? (
                                                          <img
                                                            src={
                                                              gItem.thumbnailDataUrl
                                                            }
                                                            alt={gItem.title}
                                                            referrerPolicy="no-referrer"
                                                            className="w-full h-full object-cover"
                                                          />
                                                        ) : (
                                                          <Video className="w-3.5 h-3.5 text-[#6B7280]" />
                                                        )}
                                                      </div>
                                                      <div className="min-w-0">
                                                        <p className="text-xs font-medium text-[#F3F5F8] truncate">
                                                          {gItem.title}
                                                        </p>
                                                        <p className="text-[11px] text-[#9CA3AF] tabular-nums truncate">
                                                          {formatTimerClock(
                                                            gItem.durationSec,
                                                          )}{' '}
                                                          ·{' '}
                                                          {formatFileSize(
                                                            gItem.sizeBytes,
                                                          )}
                                                        </p>
                                                      </div>
                                                    </div>
                                                    <span
                                                      className={`text-[11px] font-semibold shrink-0 ${
                                                        isPicked
                                                          ? 'text-emerald-400'
                                                          : 'text-[#38BDF8]'
                                                      }`}
                                                    >
                                                      {isPicked
                                                        ? 'Selected'
                                                        : 'Use'}
                                                    </span>
                                                  </button>
                                                );
                                              })}
                                            </div>
                                          )}
                                        </div>
                                      )}

                                      {customVideoFileName ? (
                                        <p className="text-xs text-[#E5E7EB] truncate">
                                          {customVideoFileName}
                                        </p>
                                      ) : (
                                        <p className="text-xs text-[#6B7280]">
                                          Pick a saved gallery video or upload a
                                          new one (up to 95 MB)
                                        </p>
                                      )}

                                      {customVideoUrl && (
                                        <video
                                          src={customVideoUrl}
                                          controls
                                          playsInline
                                          preload="metadata"
                                          className="w-full max-h-32 rounded-xl bg-black object-contain"
                                        />
                                      )}
                                    </div>

                                    {/* Minutes-only timer */}
                                    <div className="space-y-2">
                                      <div className="flex items-center gap-1.5 text-xs font-medium text-[#9CA3AF]">
                                        <Clock className="w-3.5 h-3.5 text-emerald-400" />
                                        <span>Call Timer (Minutes Only)</span>
                                      </div>

                                      <div className="flex flex-wrap gap-1.5">
                                        {[5, 10, 15, 20, 30].map((m) => (
                                          <button
                                            key={m}
                                            type="button"
                                            onClick={() =>
                                              setCustomDurationMin(m)
                                            }
                                            className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium tabular-nums transition-colors ${
                                              customDurationMin === m
                                                ? 'bg-emerald-600 text-white'
                                                : 'bg-white/[0.06] text-[#D1D5DB] hover:bg-white/[0.12]'
                                            }`}
                                          >
                                            {m}m
                                          </button>
                                        ))}
                                      </div>

                                      <div className="flex items-center gap-2">
                                        <input
                                          type="number"
                                          min={1}
                                          max={180}
                                          step={1}
                                          value={customDurationMin}
                                          onChange={(e) => {
                                            const val = parseInt(
                                              e.target.value,
                                              10,
                                            );
                                            setCustomDurationMin(
                                              Number.isFinite(val)
                                                ? Math.max(1, Math.min(180, val))
                                                : 1,
                                            );
                                          }}
                                          aria-label="Custom video call minutes"
                                          className="w-24 min-h-[38px] rounded-xl bg-[#0B0D11] border border-white/[0.1] px-3 text-sm text-[#F3F5F8] tabular-nums focus:outline-none focus:border-emerald-500/60"
                                        />
                                        <span className="text-xs text-[#9CA3AF]">
                                          minutes
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                                    {selectedConv.codeStatus === 'approved' ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleRevokeCustomerCall()
                                        }
                                        disabled={
                                          isSavingCustomCall ||
                                          isUploadingCustomVideo
                                        }
                                        className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.06] hover:bg-rose-500/20 hover:text-rose-300 disabled:opacity-45 text-xs font-medium text-[#D1D5DB] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                                      >
                                        <Ban className="w-3.5 h-3.5" />
                                        <span>Revoke Permission</span>
                                      </button>
                                    ) : (
                                      selectedConv.submittedCode &&
                                      selectedConv.codeStatus !== 'rejected' && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleRejectCustomerCode()
                                          }
                                          disabled={
                                            isSavingCustomCall ||
                                            isUploadingCustomVideo
                                          }
                                          className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.06] hover:bg-rose-500/20 hover:text-rose-300 disabled:opacity-45 text-xs font-medium text-[#D1D5DB] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                                        >
                                          <X className="w-3.5 h-3.5" />
                                          <span>Reject</span>
                                        </button>
                                      )
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleApproveCustomerCall()
                                      }
                                      disabled={
                                        !customVideoId ||
                                        isUploadingCustomVideo ||
                                        isSavingCustomCall
                                      }
                                      className="min-h-[40px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 disabled:cursor-not-allowed text-xs font-semibold text-white flex items-center gap-1.5 transition-colors whitespace-nowrap"
                                    >
                                      <Check className="w-3.5 h-3.5" />
                                      <span>
                                        {isSavingCustomCall
                                          ? 'Saving...'
                                          : selectedConv.codeStatus ===
                                              'approved'
                                            ? 'Update & Allow Call'
                                            : 'Allow Video Call'}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>

                            {/* Thread Message History */}
                            <div
                              ref={threadScrollContainerRef}
                              onScroll={(e) => {
                                const el = e.currentTarget;
                                const distanceFromBottom =
                                  el.scrollHeight - el.scrollTop - el.clientHeight;
                                shouldAutoScrollThreadRef.current =
                                  distanceFromBottom <= 80;
                              }}
                              className="flex-1 min-h-[260px] max-h-[380px] overflow-y-auto chat-scroll p-4 space-y-3"
                            >
                              {threadMessages.map((msg) => (
                                <MessageBubble key={msg.id} message={msg} />
                              ))}
                              <div ref={threadBottomRef} className="h-px" />
                            </div>

                            {/* Admin Reply Errors */}
                            {(adminVoiceError || adminReplyError) && (
                              <div className="px-3 py-2 border-t border-rose-500/25 bg-rose-500/12 text-xs text-rose-200 flex items-center justify-between gap-2">
                                <span className="min-w-0 truncate">
                                  {adminVoiceError || adminReplyError}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAdminVoiceError(null);
                                    setAdminReplyError(null);
                                  }}
                                  className="text-rose-200/80 hover:text-white shrink-0"
                                  aria-label="Dismiss error"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            )}

                            {/* Live Admin Reply Input (Text + Audio Upload + Mic Record) */}
                            <input
                              ref={adminAudioInputRef}
                              type="file"
                              accept="audio/*"
                              className="hidden"
                              onChange={(e) => {
                                void handleAdminAudioFileSelected(
                                  e.target.files,
                                );
                                e.target.value = '';
                              }}
                            />

                            {isRecordingAdminVoice ? (
                              <div className="p-3 border-t border-white/[0.08] bg-[#101319] flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <div className="w-9 h-9 rounded-full bg-rose-500/15 text-rose-400 flex items-center justify-center shrink-0">
                                    <Mic className="w-4 h-4" />
                                  </div>
                                  <div className="min-w-0">
                                    <p className="text-xs font-semibold text-[#F3F5F8] tabular-nums">
                                      Recording {formatTimerClock(adminRecordingSec)}
                                    </p>
                                    <p className="text-[11px] text-[#9CA3AF]">
                                      Voice message for customer
                                    </p>
                                  </div>
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  <button
                                    type="button"
                                    onClick={cancelAdminVoiceRecording}
                                    aria-label="Discard voice recording"
                                    className="min-h-[42px] px-3 rounded-xl bg-white/[0.06] hover:bg-rose-500/20 text-[#D1D5DB] hover:text-rose-300 text-xs font-medium flex items-center gap-1.5 transition-colors"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                    <span className="hidden sm:inline">
                                      Cancel
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={stopAndSendAdminVoiceRecording}
                                    aria-label="Send recorded voice message"
                                    className="min-h-[42px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] text-white text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap"
                                  >
                                    <SendHorizontal className="w-4 h-4" />
                                    <span>Send Voice</span>
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <form
                                onSubmit={handleReplySubmit}
                                className="p-3 border-t border-white/[0.08] bg-[#101319] flex items-center gap-2"
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    adminAudioInputRef.current?.click()
                                  }
                                  disabled={isSendingAudioReply}
                                  aria-label="Upload audio recording to send"
                                  title="Upload audio file"
                                  className="min-h-[44px] min-w-[44px] rounded-xl bg-white/[0.06] hover:bg-white/[0.12] disabled:opacity-40 text-[#D1D5DB] flex items-center justify-center shrink-0 transition-colors"
                                >
                                  <FileAudio className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void startAdminVoiceRecording()
                                  }
                                  disabled={isSendingAudioReply}
                                  aria-label="Record voice message"
                                  title="Record voice"
                                  className="min-h-[44px] min-w-[44px] rounded-xl bg-white/[0.06] hover:bg-emerald-500/20 hover:text-emerald-300 disabled:opacity-40 text-[#D1D5DB] flex items-center justify-center shrink-0 transition-colors"
                                >
                                  <Mic className="w-4 h-4" />
                                </button>
                                <label
                                  htmlFor="admin-reply-input"
                                  className="sr-only"
                                >
                                  Reply to customer
                                </label>
                                <input
                                  id="admin-reply-input"
                                  type="text"
                                  value={replyText}
                                  onChange={(e) => setReplyText(e.target.value)}
                                  placeholder={
                                    isSendingAudioReply
                                      ? 'Sending voice note...'
                                      : 'Write a reply...'
                                  }
                                  className="flex-1 min-w-0 min-h-[44px] rounded-xl bg-[#181C25] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                                />
                                <button
                                  type="submit"
                                  disabled={
                                    !replyText.trim() ||
                                    isSendingReply ||
                                    isSendingAudioReply
                                  }
                                  aria-label="Send admin reply"
                                  className="min-h-[44px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium flex items-center gap-2 shrink-0 transition-colors whitespace-nowrap"
                                >
                                  <SendHorizontal className="w-4 h-4" />
                                  <span className="hidden sm:inline">
                                    Reply
                                  </span>
                                </button>
                              </form>
                            )}
                          </>
                        ) : (
                          <div className="flex-1 flex items-center justify-center p-8 text-sm text-[#9CA3AF]">
                            Select a customer from the left to view messages.
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* SECTION 2B: DEDICATED BLOCKED CUSTOMERS LIST */}
              {activeSection === 'blockedUsers' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 h-8 rounded-xl bg-rose-500/15 border border-rose-500/25 flex items-center justify-center text-rose-400 shrink-0">
                        <Ban className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          Blocked Customers
                        </h2>
                        <p className="mt-0.5 text-xs text-[#9CA3AF]">
                          Blocked visitors are kept separately here and cannot
                          send messages or start calls.
                        </p>
                      </div>
                    </div>
                    <span className="text-sm font-semibold text-rose-400 tabular-nums shrink-0">
                      {blockedConversations.length}
                    </span>
                  </div>

                  {blockActionError && (
                    <div className="px-4 py-2.5 border-b border-rose-500/25 bg-rose-500/12 text-xs text-rose-200 flex items-center justify-between gap-2">
                      <span>{blockActionError}</span>
                      <button
                        type="button"
                        onClick={() => setBlockActionError(null)}
                        aria-label="Dismiss error"
                        className="text-rose-200 hover:text-white"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}

                  {blockedConversations.length === 0 ? (
                    <div className="px-4 py-12 text-center space-y-2">
                      <p className="text-sm font-medium text-[#E5E7EB]">
                        No blocked customers
                      </p>
                      <p className="text-xs text-[#9CA3AF]">
                        Open any customer chat in Customer Inbox and tap Block
                        to move them into this list.
                      </p>
                    </div>
                  ) : (
                    <div className="divide-y divide-white/[0.06]">
                      {blockedConversations.map((conv) => {
                        const isUpdating =
                          togglingBlockSessionId === conv.sessionId;
                        return (
                          <div
                            key={conv.sessionId}
                            className="px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <p className="text-sm font-semibold text-[#F3F5F8] truncate">
                                  {conv.customerLabel}
                                </p>
                                <span className="text-[11px] font-medium text-rose-400 shrink-0">
                                  Blocked
                                  {conv.blockedAt
                                    ? ` · ${formatTime(conv.blockedAt)}`
                                    : ''}
                                </span>
                              </div>
                              <p className="mt-1 text-xs text-[#9CA3AF] truncate">
                                {conv.lastMessageText || 'No recent messages'}
                              </p>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={() =>
                                  openCustomerInInbox(conv.sessionId)
                                }
                                className="min-h-[38px] px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-medium text-[#E5E7EB] whitespace-nowrap transition-colors"
                              >
                                View Chat
                              </button>
                              <button
                                type="button"
                                disabled={isUpdating}
                                onClick={() =>
                                  void handleToggleBlockCustomer(
                                    conv.sessionId,
                                    false,
                                  )
                                }
                                className="min-h-[38px] px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white whitespace-nowrap transition-colors"
                              >
                                {isUpdating ? 'Unblocking...' : 'Unblock'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* SECTION 3: 1ST–4TH MESSAGE AUTO-REPLY SETUP */}
              {activeSection === 'autoReplies' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <div className="p-2 bg-[#0E1117] border-b border-white/[0.08] grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                    {setupTabs.map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setActiveSetupTab(tab.key)}
                        className={`min-h-[42px] px-3 rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap truncate tabular-nums ${
                          activeSetupTab === tab.key
                            ? 'bg-[#1D2330] text-[#F3F5F8] border border-white/[0.08]'
                            : 'text-[#9CA3AF] hover:text-[#F3F5F8]'
                        }`}
                      >
                        {tab.tabLabel} (
                        {countActiveItems(sequenceConfigs[tab.key])})
                      </button>
                    ))}
                  </div>

                  <AutoReplySetupCard
                    key={activeSetupMeta.key}
                    title={activeSetupMeta.title}
                    subtitle={activeSetupMeta.subtitle}
                    config={sequenceConfigs[activeSetupMeta.key]}
                    storagePrefix={activeSetupMeta.storagePrefix}
                    loadState={sequenceLoadStates[activeSetupMeta.key]}
                    onSave={async (next) => {
                      const saved =
                        await getMessagingService().saveSequenceConfig(
                          activeSetupMeta.key,
                          next,
                        );
                      setSequenceConfigs((prev) => ({
                        ...prev,
                        [activeSetupMeta.key]: saved,
                      }));
                      return saved;
                    }}
                  />
                </section>
              )}

              {/* SECTION 4: WELCOME VIDEO CALL & CALL REPLIES */}
              {activeSection === 'welcomeCall' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Video className="w-4 h-4 text-emerald-400 shrink-0" />
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          Welcome Call Setup
                        </h2>
                      </div>
                      <p className="mt-0.5 text-xs text-[#9CA3AF]">
                        Rings before answering on 1st call, plays saved video,
                        then auto-disconnects
                      </p>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={welcomeCallConfig.enabled}
                      aria-label="Enable Welcome Video Call"
                      disabled={welcomeCallLoadState !== 'loaded'}
                      onClick={() => {
                        if (welcomeCallLoadState !== 'loaded') return;
                        const next = {
                          ...welcomeCallConfig,
                          enabled: !welcomeCallConfig.enabled,
                        };
                        setWelcomeCallConfig(next);
                        void persistWelcomeCallConfig(next);
                      }}
                      className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full disabled:opacity-40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70 ${
                        welcomeCallConfig.enabled
                          ? 'bg-emerald-600'
                          : 'bg-white/[0.14]'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                          welcomeCallConfig.enabled
                            ? 'translate-x-6'
                            : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>

                  <div className="p-4 space-y-4">
                    <input
                      ref={videoInputRef}
                      type="file"
                      accept="video/*"
                      className="hidden"
                      onChange={(e) => {
                        void handleWelcomeVideoSelected(e.target.files);
                        e.target.value = '';
                      }}
                    />

                    {callError && (
                      <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 px-3 py-2 text-xs text-amber-200">
                        {callError}
                      </div>
                    )}

                    {welcomeCallLoadState === 'loading' ? (
                      <div className="py-5 text-center text-xs sm:text-sm text-[#9CA3AF]">
                        Loading welcome call settings from Hosting...
                      </div>
                    ) : welcomeCallLoadState === 'error' ? (
                      <div className="py-5 text-center text-xs sm:text-sm text-rose-300">
                        Could not load saved welcome video from Hosting. Check
                        the error banner above and tap Retry before editing.
                      </div>
                    ) : welcomeCallConfig.videoId &&
                      welcomeCallConfig.videoUrl ? (
                      <div className="space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs sm:text-sm font-medium text-[#F3F5F8] truncate">
                              {welcomeCallConfig.videoFileName ||
                                'Welcome Video'}
                            </p>
                            <p className="text-xs text-[#9CA3AF] tabular-nums">
                              Saved on Hosting · Duration{' '}
                              {welcomeCallConfig.videoDurationSec}s
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {!galleryVideos.some(
                              (v) => v.videoId === welcomeCallConfig.videoId,
                            ) && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleSaveCurrentWelcomeToGallery()
                                }
                                disabled={isSavingCall}
                                className="min-h-[38px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#38BDF8] transition-colors whitespace-nowrap"
                              >
                                Save to Gallery
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setShowWelcomeGalleryPicker((prev) => !prev)
                              }
                              disabled={isSavingCall}
                              className="min-h-[38px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                            >
                              <Film className="w-3.5 h-3.5 text-emerald-400" />
                              <span className="tabular-nums">
                                Gallery ({galleryVideos.length})
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => videoInputRef.current?.click()}
                              disabled={isSavingCall}
                              className="min-h-[38px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#F3F5F8] transition-colors whitespace-nowrap"
                            >
                              Upload New
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRemoveWelcomeVideo()}
                              disabled={isSavingCall}
                              aria-label="Remove welcome video"
                              className="min-h-[38px] min-w-[38px] rounded-xl flex items-center justify-center text-[#9CA3AF] hover:text-rose-400 hover:bg-white/[0.06] transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        <video
                          src={welcomeCallConfig.videoUrl}
                          controls
                          playsInline
                          preload="metadata"
                          className="w-full max-h-60 rounded-xl bg-black object-contain"
                        />
                      </div>
                    ) : (
                      <div className="rounded-xl bg-[#0E1117] border border-dashed border-white/[0.14] p-5 text-center space-y-3">
                        <p className="text-xs sm:text-sm text-[#9CA3AF]">
                          {welcomeCallConfig.videoId
                            ? 'Loading saved welcome video from Hosting...'
                            : 'Upload a welcome video file or pick one from your Gallery to play automatically on a customer’s 1st video call.'}
                        </p>
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          <button
                            type="button"
                            onClick={() => videoInputRef.current?.click()}
                            disabled={isSavingCall}
                            className="min-h-[44px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs sm:text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                          >
                            <Upload className="w-4 h-4" />
                            <span>
                              {isSavingCall
                                ? 'Uploading to Hosting...'
                                : 'Upload Welcome Video'}
                            </span>
                          </button>
                          {galleryVideos.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setShowWelcomeGalleryPicker((prev) => !prev)
                              }
                              disabled={isSavingCall}
                              className="min-h-[44px] px-4 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] text-xs sm:text-sm font-medium text-[#F3F5F8] inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                            >
                              <Film className="w-4 h-4 text-emerald-400" />
                              <span className="tabular-nums">
                                Choose from Gallery ({galleryVideos.length})
                              </span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {showWelcomeGalleryPicker && (
                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.08] p-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[#F3F5F8]">
                            Pick a Video from Gallery
                          </span>
                          <button
                            type="button"
                            onClick={() => setShowWelcomeGalleryPicker(false)}
                            className="text-xs text-[#9CA3AF] hover:text-white"
                          >
                            Close
                          </button>
                        </div>
                        {galleryVideos.length === 0 ? (
                          <p className="py-3 text-center text-xs text-[#6B7280]">
                            No videos saved in Gallery yet.
                          </p>
                        ) : (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-60 overflow-y-auto chat-scroll">
                            {galleryVideos.map((gItem) => {
                              const isCurrent =
                                welcomeCallConfig.videoId === gItem.videoId;
                              return (
                                <button
                                  key={gItem.videoId}
                                  type="button"
                                  disabled={isSavingCall}
                                  onClick={() =>
                                    void handleSelectGalleryVideoForWelcome(
                                      gItem,
                                    )
                                  }
                                  className={`p-2 rounded-xl border text-left flex items-center gap-2.5 transition-colors ${
                                    isCurrent
                                      ? 'bg-emerald-500/12 border-emerald-500/40'
                                      : 'bg-[#12151C] border-white/[0.07] hover:border-white/[0.18]'
                                  }`}
                                >
                                  <div className="w-14 h-10 rounded-lg bg-[#181C25] overflow-hidden flex items-center justify-center shrink-0">
                                    {gItem.thumbnailDataUrl ? (
                                      <img
                                        src={gItem.thumbnailDataUrl}
                                        alt={gItem.title}
                                        referrerPolicy="no-referrer"
                                        className="w-full h-full object-cover"
                                      />
                                    ) : (
                                      <Video className="w-4 h-4 text-[#6B7280]" />
                                    )}
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-medium text-[#F3F5F8] truncate">
                                      {gItem.title}
                                    </p>
                                    <p className="text-[11px] text-[#9CA3AF] tabular-nums truncate">
                                      {formatTimerClock(gItem.durationSec)} ·{' '}
                                      {formatFileSize(gItem.sizeBytes)}
                                    </p>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                      <div>
                        <label
                          htmlFor="welcome-call-ring-sec"
                          className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                        >
                          Ring Time Before Answer (seconds)
                        </label>
                        <input
                          id="welcome-call-ring-sec"
                          type="number"
                          min={1}
                          max={30}
                          value={welcomeCallConfig.ringDurationSec}
                          onChange={(e) => {
                            const val = Number(e.target.value) || 5;
                            setWelcomeCallConfig((prev) => ({
                              ...prev,
                              ringDurationSec: Math.max(1, Math.min(30, val)),
                            }));
                            setCallDirty(true);
                          }}
                          className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] tabular-nums focus:outline-none focus:border-emerald-500/60"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="welcome-call-duration-sec"
                          className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                        >
                          Auto-Disconnect Timer (seconds)
                        </label>
                        <input
                          id="welcome-call-duration-sec"
                          type="number"
                          min={5}
                          max={300}
                          value={welcomeCallConfig.callDurationSec}
                          onChange={(e) => {
                            const val = Number(e.target.value) || 30;
                            setWelcomeCallConfig((prev) => ({
                              ...prev,
                              callDurationSec: Math.max(5, Math.min(300, val)),
                            }));
                            setCallDirty(true);
                          }}
                          className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] tabular-nums focus:outline-none focus:border-emerald-500/60"
                        />
                      </div>
                    </div>

                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={
                          isSavingCall || welcomeCallLoadState !== 'loaded'
                        }
                        onClick={() =>
                          void persistWelcomeCallConfig(welcomeCallConfig)
                        }
                        className={`min-h-[42px] px-4 rounded-xl disabled:opacity-40 disabled:pointer-events-none text-xs sm:text-sm font-semibold text-white flex items-center gap-2 transition-colors whitespace-nowrap ${
                          callDirty
                            ? 'bg-[#0099FF] hover:bg-[#19A5FF]'
                            : 'bg-emerald-600 hover:bg-emerald-500'
                        }`}
                      >
                        <Check className="w-4 h-4" />
                        <span>
                          {isSavingCall
                            ? 'Saving to Hosting...'
                            : callSaved
                              ? 'Saved on Hosting'
                              : 'Save Call Settings'}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* Call Auto-Reply Sub-Tabs */}
                  <div className="border-t border-white/[0.08]">
                    <div className="p-2 bg-[#0E1117] border-b border-white/[0.08] grid grid-cols-2 gap-1.5">
                      {callReplyTabs.map((tab) => (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setActiveCallReplyTab(tab.key)}
                          className={`min-h-[42px] px-3 rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap truncate tabular-nums ${
                            activeCallReplyTab === tab.key
                              ? 'bg-[#1D2330] text-[#F3F5F8] border border-white/[0.08]'
                              : 'text-[#9CA3AF] hover:text-[#F3F5F8]'
                          }`}
                        >
                          {tab.tabLabel} (
                          {countActiveItems(sequenceConfigs[tab.key])})
                        </button>
                      ))}
                    </div>

                    <AutoReplySetupCard
                      key={activeCallReplyMeta.key}
                      title={activeCallReplyMeta.title}
                      subtitle={activeCallReplyMeta.subtitle}
                      config={sequenceConfigs[activeCallReplyMeta.key]}
                      storagePrefix={activeCallReplyMeta.storagePrefix}
                      loadState={sequenceLoadStates[activeCallReplyMeta.key]}
                      onSave={async (next) => {
                        const saved =
                          await getMessagingService().saveSequenceConfig(
                            activeCallReplyMeta.key,
                            next,
                          );
                        setSequenceConfigs((prev) => ({
                          ...prev,
                          [activeCallReplyMeta.key]: saved,
                        }));
                        return saved;
                      }}
                    />
                  </div>
                </section>
              )}

              {/* SECTION 4B: REUSABLE ADMIN VIDEO GALLERY */}
              {activeSection === 'videoGallery' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <input
                    ref={galleryVideoInputRef}
                    type="file"
                    accept="video/*"
                    className="hidden"
                    onChange={(e) => {
                      void handleGalleryVideoUpload(e.target.files);
                      e.target.value = '';
                    }}
                  />

                  <div className="px-4 py-3.5 border-b border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Film className="w-4 h-4 text-[#0099FF] shrink-0" />
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          Admin Video Gallery
                        </h2>
                      </div>
                      <p className="mt-0.5 text-xs text-[#9CA3AF]">
                        Upload once and keep videos stored permanently—assign any
                        saved video to a customer call without re-uploading.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={
                          galleryLoadState === 'loading' ||
                          isUploadingGalleryVideo
                        }
                        onClick={() => void loadVideoGallery(true)}
                        className="min-h-[40px] px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] disabled:opacity-50 text-xs font-medium text-[#E5E7EB] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${
                            galleryLoadState === 'loading' ? 'animate-spin' : ''
                          }`}
                        />
                        <span>Refresh</span>
                      </button>

                      <button
                        type="button"
                        disabled={isUploadingGalleryVideo}
                        onClick={() => galleryVideoInputRef.current?.click()}
                        className="min-h-[40px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs sm:text-sm font-semibold text-white flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      >
                        <Upload className="w-4 h-4" />
                        <span>
                          {isUploadingGalleryVideo
                            ? `Uploading ${galleryUploadPercent ?? 0}%`
                            : 'Upload Video'}
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="p-4 space-y-4">
                    {gallerySyncWarning && (
                      <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-200">
                        <span>{gallerySyncWarning}</span>
                        <button
                          type="button"
                          onClick={() => selectSection('firebase')}
                          className="text-xs font-semibold text-amber-300 underline whitespace-nowrap self-start sm:self-auto"
                        >
                          Open Hosting Storage
                        </button>
                      </div>
                    )}

                    {galleryError && (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {galleryError}
                      </div>
                    )}

                    {gallerySuccessMsg && (
                      <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                        {gallerySuccessMsg}
                      </div>
                    )}

                    {previewGalleryItem && (
                      <div className="rounded-xl bg-[#0B0D11] border border-white/[0.1] p-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs sm:text-sm font-semibold text-[#F3F5F8] truncate">
                              {previewGalleryItem.item.title}
                            </p>
                            <p className="text-[11px] text-[#9CA3AF] tabular-nums">
                              {formatTimerClock(
                                previewGalleryItem.item.durationSec,
                              )}{' '}
                              ·{' '}
                              {formatFileSize(previewGalleryItem.item.sizeBytes)}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPreviewGalleryItem(null)}
                            aria-label="Close video preview"
                            className="min-h-[34px] min-w-[34px] rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#D1D5DB] flex items-center justify-center shrink-0"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>

                        {previewGalleryItem.loading ? (
                          <div className="h-48 rounded-lg bg-[#12151C] flex items-center justify-center text-xs text-[#9CA3AF]">
                            Loading video stream from Hosting...
                          </div>
                        ) : previewGalleryItem.url ? (
                          <video
                            src={previewGalleryItem.url}
                            controls
                            autoPlay
                            playsInline
                            className="w-full max-h-72 rounded-lg bg-black object-contain"
                          />
                        ) : (
                          <div className="h-36 rounded-lg bg-[#12151C] flex items-center justify-center text-xs text-rose-300">
                            Video data could not be loaded. Try uploading again.
                          </div>
                        )}
                      </div>
                    )}

                    {galleryVideos.length > 0 && (
                      <div className="relative sm:max-w-sm">
                        <Search className="w-4 h-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={gallerySearch}
                          onChange={(e) => setGallerySearch(e.target.value)}
                          placeholder="Search saved videos..."
                          aria-label="Search saved videos"
                          className="w-full min-h-[40px] rounded-xl bg-[#0E1117] border border-white/[0.08] pl-9 pr-3 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                        />
                      </div>
                    )}

                    {galleryLoadState === 'loading' &&
                    galleryVideos.length === 0 ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        {[1, 2, 3].map((idx) => (
                          <div
                            key={idx}
                            className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3 space-y-2.5 animate-pulse"
                          >
                            <div className="aspect-video rounded-lg bg-white/[0.05]" />
                            <div className="h-4 w-2/3 rounded bg-white/[0.06]" />
                            <div className="h-3 w-1/2 rounded bg-white/[0.04]" />
                          </div>
                        ))}
                      </div>
                    ) : galleryVideos.length === 0 ? (
                      <div className="rounded-xl bg-[#0E1117] border border-dashed border-white/[0.14] px-4 py-10 text-center space-y-3">
                        <div className="w-11 h-11 mx-auto rounded-xl bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-[#0099FF]">
                          <Film className="w-5 h-5" />
                        </div>
                        <div className="max-w-sm mx-auto space-y-1">
                          <p className="text-sm font-medium text-[#F3F5F8]">
                            No videos in Gallery yet
                          </p>
                          <p className="text-xs text-[#9CA3AF]">
                            Upload your call videos once here. You can select
                            any saved video for any customer or Welcome Call in
                            one tap.
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={isUploadingGalleryVideo}
                          onClick={() => galleryVideoInputRef.current?.click()}
                          className="min-h-[42px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] text-xs sm:text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                        >
                          <Upload className="w-4 h-4" />
                          <span>Upload First Video</span>
                        </button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                        {galleryVideos
                          .filter((item) => {
                            const q = gallerySearch.trim().toLowerCase();
                            if (!q) return true;
                            return (
                              item.title.toLowerCase().includes(q) ||
                              item.fileName.toLowerCase().includes(q)
                            );
                          })
                          .map((item) => {
                            const isWelcomeActive =
                              welcomeCallConfig.videoId === item.videoId;
                            const isInboxSelected =
                              customVideoId === item.videoId;
                            const isEditing = editingGalleryId === item.videoId;
                            const isConfirmDelete =
                              confirmDeleteGalleryId === item.videoId;
                            const isDeleting =
                              deletingGalleryId === item.videoId;

                            return (
                              <div
                                key={item.videoId}
                                className="rounded-xl bg-[#0E1117] border border-white/[0.08] overflow-hidden flex flex-col"
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handlePreviewGalleryVideo(item)
                                  }
                                  aria-label={`Preview ${item.title}`}
                                  className="relative aspect-video w-full bg-[#151923] overflow-hidden group text-left"
                                >
                                  {item.thumbnailDataUrl ? (
                                    <img
                                      src={item.thumbnailDataUrl}
                                      alt={item.title}
                                      referrerPolicy="no-referrer"
                                      className="w-full h-full object-cover"
                                    />
                                  ) : (
                                    <div className="w-full h-full flex items-center justify-center text-[#6B7280]">
                                      <Video className="w-8 h-8" />
                                    </div>
                                  )}
                                  <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent flex items-center justify-center">
                                    <span className="w-10 h-10 rounded-full bg-black/65 border border-white/20 flex items-center justify-center text-white group-hover:scale-105 transition-transform">
                                      <Play className="w-4 h-4 ml-0.5" />
                                    </span>
                                  </div>
                                  <span className="absolute bottom-2 right-2 text-[11px] font-medium text-white/95 tabular-nums">
                                    {formatTimerClock(item.durationSec)}
                                  </span>
                                </button>

                                <div className="p-3 flex-1 flex flex-col justify-between gap-3">
                                  <div className="space-y-1">
                                    {isEditing ? (
                                      <div className="flex items-center gap-1.5">
                                        <input
                                          type="text"
                                          maxLength={120}
                                          value={editingGalleryTitle}
                                          onChange={(e) =>
                                            setEditingGalleryTitle(
                                              e.target.value,
                                            )
                                          }
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                              e.preventDefault();
                                              void handleSaveGalleryRename(
                                                item.videoId,
                                              );
                                            } else if (e.key === 'Escape') {
                                              setEditingGalleryId(null);
                                            }
                                          }}
                                          aria-label="Edit video title"
                                          className="flex-1 min-w-0 min-h-[34px] rounded-lg bg-[#181C25] border border-white/[0.15] px-2.5 text-xs text-[#F3F5F8] focus:outline-none focus:border-[#0099FF]"
                                        />
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleSaveGalleryRename(
                                              item.videoId,
                                            )
                                          }
                                          className="min-h-[34px] px-2.5 rounded-lg bg-emerald-600 text-xs font-medium text-white shrink-0"
                                        >
                                          Save
                                        </button>
                                      </div>
                                    ) : (
                                      <div className="flex items-start justify-between gap-2">
                                        <p className="text-xs sm:text-sm font-semibold text-[#F3F5F8] truncate">
                                          {item.title}
                                        </p>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setEditingGalleryId(item.videoId);
                                            setEditingGalleryTitle(item.title);
                                          }}
                                          aria-label={`Rename ${item.title}`}
                                          className="text-[#9CA3AF] hover:text-white p-1 shrink-0"
                                        >
                                          <Pencil className="w-3.5 h-3.5" />
                                        </button>
                                      </div>
                                    )}

                                    <p className="text-[11px] text-[#9CA3AF] tabular-nums truncate">
                                      {formatFileSize(item.sizeBytes)}
                                      {isWelcomeActive
                                        ? ' · Active Welcome Call'
                                        : ''}
                                      {isInboxSelected
                                        ? ' · Selected for Inbox'
                                        : ''}
                                    </p>
                                  </div>

                                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/[0.06]">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleAssignGalleryVideoToInbox(item)
                                      }
                                      className="flex-1 min-h-[36px] px-2.5 rounded-lg bg-[#0099FF] hover:bg-[#19A5FF] text-[11px] font-semibold text-white whitespace-nowrap transition-colors"
                                    >
                                      Set for Customer
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isSavingCall || isWelcomeActive}
                                      onClick={() =>
                                        void handleSelectGalleryVideoForWelcome(
                                          item,
                                        )
                                      }
                                      className={`min-h-[36px] px-2.5 rounded-lg text-[11px] font-medium whitespace-nowrap transition-colors ${
                                        isWelcomeActive
                                          ? 'bg-emerald-500/15 text-emerald-300 cursor-default'
                                          : 'bg-white/[0.07] hover:bg-white/[0.13] text-[#E5E7EB]'
                                      }`}
                                    >
                                      {isWelcomeActive
                                        ? 'Welcome Active'
                                        : 'Set Welcome'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isDeleting}
                                      onClick={() =>
                                        void handleDeleteGalleryVideo(
                                          item.videoId,
                                        )
                                      }
                                      onBlur={() =>
                                        setConfirmDeleteGalleryId((prev) =>
                                          prev === item.videoId ? null : prev,
                                        )
                                      }
                                      aria-label={`Delete ${item.title}`}
                                      className={`min-h-[36px] px-2.5 rounded-lg text-[11px] font-medium flex items-center justify-center gap-1 whitespace-nowrap transition-colors ${
                                        isConfirmDelete
                                          ? 'bg-rose-600 text-white'
                                          : 'bg-white/[0.05] hover:bg-rose-500/20 text-[#9CA3AF] hover:text-rose-300'
                                      }`}
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                      {isConfirmDelete && (
                                        <span>Confirm</span>
                                      )}
                                    </button>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                </section>
              )}

              {/* SECTION 5: POST-WELCOME CODE PROMPT & NO-CALL REPLY */}
              {activeSection === 'postCode' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <div className="p-2 bg-[#0E1117] border-b border-white/[0.08] grid grid-cols-2 gap-1.5">
                    {postCodeTabs.map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setActivePostCodeTab(tab.key)}
                        className={`min-h-[42px] px-3 rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap truncate tabular-nums ${
                          activePostCodeTab === tab.key
                            ? 'bg-[#1D2330] text-[#F3F5F8] border border-white/[0.08]'
                            : 'text-[#9CA3AF] hover:text-[#F3F5F8]'
                        }`}
                      >
                        {tab.tabLabel} (
                        {countActiveItems(sequenceConfigs[tab.key])})
                      </button>
                    ))}
                  </div>

                  <AutoReplySetupCard
                    key={activePostCodeMeta.key}
                    title={activePostCodeMeta.title}
                    subtitle={activePostCodeMeta.subtitle}
                    config={sequenceConfigs[activePostCodeMeta.key]}
                    storagePrefix={activePostCodeMeta.storagePrefix}
                    loadState={sequenceLoadStates[activePostCodeMeta.key]}
                    onSave={async (next) => {
                      const saved =
                        await getMessagingService().saveSequenceConfig(
                          activePostCodeMeta.key,
                          next,
                        );
                      setSequenceConfigs((prev) => ({
                        ...prev,
                        [activePostCodeMeta.key]: saved,
                      }));
                      return saved;
                    }}
                  />
                </section>
              )}

              {/* SECTION 5B: KEYWORD-BASED AUTO-REPLIES */}
              {activeSection === 'keywordReplies' && (
                <KeywordRepliesPanel
                  config={keywordRepliesConfig}
                  loadState={keywordRepliesLoadState}
                  onSave={async (next) => {
                    const saved =
                      await getMessagingService().saveKeywordRepliesConfig(next);
                    setKeywordRepliesConfig(saved);
                    return saved;
                  }}
                />
              )}

              {/* SECTION: ANDROID APP (.APK) UPLOAD & CUSTOMER DOWNLOAD */}
              {activeSection === 'androidApp' && (
                <div className="space-y-5">
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
                          <Smartphone className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm font-semibold text-[#F3F5F8]">
                              Android App (.apk) Distribution
                            </h2>
                            <span
                              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                                apkConfig.available
                                  ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-300'
                                  : apkConfig.fileId
                                    ? 'bg-amber-500/15 border border-amber-500/30 text-amber-300'
                                    : 'bg-white/[0.07] text-[#9CA3AF]'
                              }`}
                            >
                              {apkConfig.available
                                ? 'Live for Customers'
                                : apkConfig.fileId
                                  ? 'Paused'
                                  : 'No APK Uploaded'}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-[#9CA3AF] leading-relaxed">
                            Upload your compiled <code className="text-[#E5E7EB]">.apk</code>{' '}
                            file directly to hosting storage. When enabled, tapping the
                            header Download icon starts an automatic APK download and shows
                            an install permission popup to customers.
                          </p>
                        </div>
                      </div>

                      {apkConfig.fileId && (
                        <button
                          type="button"
                          disabled={isSavingApk || isUploadingApk}
                          onClick={() => void handleToggleApkEnabled()}
                          className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                            apkEnabledDraft
                              ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                              : 'bg-white/[0.08] hover:bg-white/[0.14] text-[#D1D5DB]'
                          }`}
                        >
                          {apkEnabledDraft ? 'Customer Download: ON' : 'Customer Download: OFF'}
                        </button>
                      )}
                    </div>

                    <input
                      ref={apkFileInputRef}
                      type="file"
                      accept=".apk,application/vnd.android.package-archive"
                      className="hidden"
                      onChange={(e) => {
                        void handleApkFileSelected(e.target.files);
                        e.target.value = '';
                      }}
                    />

                    {apkError && (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {apkError}
                      </div>
                    )}
                    {apkSuccessMsg && (
                      <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                        {apkSuccessMsg}
                      </div>
                    )}

                    {/* Upload Area */}
                    <div className="rounded-xl bg-[#0E1117] border border-dashed border-white/[0.14] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="space-y-1 min-w-0">
                        <p className="text-xs sm:text-sm font-medium text-[#F3F5F8]">
                          {apkConfig.fileId
                            ? 'Upload New APK Version'
                            : 'Upload Android APK File'}
                        </p>
                        <p className="text-xs text-[#9CA3AF]">
                          Supports <code className="text-[#D1D5DB]">.apk</code> packages up
                          to 150 MB via chunked hosting upload
                        </p>
                        {apkUploadPercent !== null && (
                          <div className="pt-2 space-y-1.5">
                            <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                              <div
                                style={{width: `${apkUploadPercent}%`}}
                                className="h-full bg-[#0099FF] transition-all duration-150"
                              />
                            </div>
                            <p className="text-[11px] text-[#38BDF8] tabular-nums">
                              Uploading APK to hosting server... {apkUploadPercent}%
                            </p>
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={isUploadingApk}
                        onClick={() => apkFileInputRef.current?.click()}
                        className="min-h-[44px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs sm:text-sm font-semibold text-white inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Upload className="w-4 h-4" />
                        <span>
                          {isUploadingApk
                            ? `Uploading ${apkUploadPercent ?? 0}%`
                            : apkConfig.fileId
                              ? 'Replace APK'
                              : 'Upload .apk File'}
                        </span>
                      </button>
                    </div>

                    {/* Current Uploaded APK Card */}
                    {apkConfig.fileId && (
                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.08] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-semibold text-[#F3F5F8] truncate">
                              {apkConfig.fileName}
                            </p>
                            {apkConfig.version && (
                              <span className="px-2 py-0.5 rounded-md bg-white/[0.07] text-[11px] font-mono text-[#D1D5DB]">
                                v{apkConfig.version}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-[#9CA3AF] tabular-nums">
                            {formatFileSize(apkConfig.sizeBytes)} ·{' '}
                            <span className="text-emerald-300 font-medium">
                              {apkConfig.downloadCount} downloads
                            </span>
                            {apkConfig.uploadedAt
                              ? ` · Uploaded ${formatTime(apkConfig.uploadedAt)}`
                              : ''}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {apkConfig.available && (
                            <a
                              href={apkConfig.downloadUrl || '/api/apk/download'}
                              download={apkConfig.fileName || 'app-release.apk'}
                              className="min-h-[38px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.13] text-xs font-medium text-[#F3F5F8] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                            >
                              <Download className="w-3.5 h-3.5 text-emerald-400" />
                              <span>Test Download</span>
                            </a>
                          )}

                          <button
                            type="button"
                            disabled={isDeletingApk}
                            onClick={() => void handleDeleteApk()}
                            onBlur={() => setConfirmDeleteApk(false)}
                            className={`min-h-[38px] px-3 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                              confirmDeleteApk
                                ? 'bg-rose-600 text-white'
                                : 'bg-white/[0.05] hover:bg-rose-500/20 text-[#9CA3AF] hover:text-rose-300'
                            }`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>
                              {isDeletingApk
                                ? 'Removing...'
                                : confirmDeleteApk
                                  ? 'Confirm Delete'
                                  : 'Delete APK'}
                            </span>
                          </button>
                        </div>
                      </div>
                    )}
                  </section>

                  {/* APK Popup Details Form */}
                  {apkConfig.fileId && (
                    <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                      <div className="px-4 py-3.5 border-b border-white/[0.08]">
                        <h3 className="text-sm font-semibold text-[#F3F5F8]">
                          Download Popup Details
                        </h3>
                        <p className="mt-0.5 text-xs text-[#9CA3AF]">
                          Shown to customers inside the download &amp; install permission
                          popup
                        </p>
                      </div>

                      <form
                        onSubmit={(e) => void handleSaveApkSettings(e)}
                        className="p-4 space-y-4"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div>
                            <label
                              htmlFor="apk-app-name"
                              className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                            >
                              App Name
                            </label>
                            <input
                              id="apk-app-name"
                              type="text"
                              maxLength={64}
                              value={apkAppNameDraft}
                              onChange={(e) => setApkAppNameDraft(e.target.value)}
                              placeholder={
                                brandAppName.trim() ||
                                brandName.trim() ||
                                'Android App'
                              }
                              className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor="apk-version"
                              className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                            >
                              Version (Optional)
                            </label>
                            <input
                              id="apk-version"
                              type="text"
                              maxLength={32}
                              value={apkVersionDraft}
                              onChange={(e) => setApkVersionDraft(e.target.value)}
                              placeholder="1.0.0"
                              className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                            />
                          </div>
                        </div>

                        <div>
                          <label
                            htmlFor="apk-release-note"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Custom Note in Install Popup (Optional)
                          </label>
                          <textarea
                            id="apk-release-note"
                            rows={2}
                            maxLength={400}
                            value={apkReleaseNoteDraft}
                            onChange={(e) => setApkReleaseNoteDraft(e.target.value)}
                            placeholder="e.g. Tap Open once downloaded and allow install from this source."
                            className="w-full rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 py-2.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60 resize-none"
                          />
                        </div>

                        <div className="flex justify-end">
                          <button
                            type="submit"
                            disabled={isSavingApk || isUploadingApk}
                            className="min-h-[42px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs sm:text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                          >
                            <Check className="w-4 h-4" />
                            <span>
                              {isSavingApk ? 'Saving...' : 'Save App Settings'}
                            </span>
                          </button>
                        </div>
                      </form>
                    </section>
                  )}
                </div>
              )}

              {/* SECTION 6: BRANDING, PROFILE LOGO & HOME SCREEN APP ICON */}
              {activeSection === 'branding' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <div className="px-4 py-3.5 border-b border-white/[0.08]">
                    <h2 className="text-sm font-semibold text-[#F3F5F8]">
                      Header Name, Profile Logo &amp; App Icon
                    </h2>
                    <p className="mt-0.5 text-xs text-[#9CA3AF]">
                      Saved on your hosting server for the chat header and the
                      Add to Home Screen app icon
                    </p>
                  </div>

                  <form
                    onSubmit={(e) => void handleSaveBrandProfile(e)}
                    className="p-4 space-y-5"
                  >
                    <input
                      ref={logoInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        handleLogoFileChange(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <input
                      ref={appIconInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        handleAppIconFileChange(e.target.files);
                        e.target.value = '';
                      }}
                    />

                    {brandError && (
                      <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 px-3 py-2 text-xs text-amber-200">
                        {brandError}
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label
                          htmlFor="brand-display-name"
                          className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                        >
                          Header Name (Chat Top Bar)
                        </label>
                        <input
                          id="brand-display-name"
                          type="text"
                          maxLength={64}
                          value={brandName}
                          onChange={(e) => {
                            setBrandName(e.target.value);
                            setBrandDirty(true);
                          }}
                          placeholder="Messages"
                          className="w-full min-h-[44px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="brand-app-name"
                          className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                        >
                          App Name (Phone Home Screen)
                        </label>
                        <input
                          id="brand-app-name"
                          type="text"
                          maxLength={64}
                          value={brandAppName}
                          onChange={(e) => {
                            setBrandAppName(e.target.value);
                            setBrandDirty(true);
                          }}
                          placeholder={brandName.trim() || 'Messages'}
                          className="w-full min-h-[44px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-emerald-500/60"
                        />
                      </div>
                    </div>

                    {/* Profile Logo */}
                    <div className="pt-4 border-t border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <div className="w-14 h-14 rounded-full bg-[#1B202B] border border-white/[0.12] overflow-hidden flex items-center justify-center text-[#9CA3AF] shrink-0">
                          {brandLogoUrl ? (
                            <img
                              src={brandLogoUrl}
                              alt={brandName || 'Profile logo preview'}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <UserIcon className="w-6 h-6 stroke-[1.6]" />
                          )}
                        </div>

                        <div className="min-w-0">
                          <p className="text-xs sm:text-sm font-medium text-[#F3F5F8]">
                            Chat Profile Logo
                          </p>
                          <p className="text-xs text-[#9CA3AF]">
                            Shown in chat header and call screens
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => logoInputRef.current?.click()}
                          className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs sm:text-sm font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <ImagePlus className="w-4 h-4 text-[#0099FF]" />
                          <span>
                            {brandLogoUrl
                              ? 'Change Profile Logo'
                              : 'Upload Profile Logo'}
                          </span>
                        </button>

                        {brandLogoUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              setBrandLogoUrl('');
                              setBrandDirty(true);
                            }}
                            className="min-h-[40px] px-3 rounded-xl bg-white/[0.05] hover:bg-rose-500/15 hover:text-rose-300 text-xs font-medium text-[#9CA3AF] transition-colors whitespace-nowrap"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Home Screen App Icon & Installed Shortcut Preview */}
                    <div className="pt-4 border-t border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="flex items-center gap-4 min-w-0">
                        <div className="flex flex-col items-center gap-1.5 w-16 shrink-0">
                          <div className="w-14 h-14 rounded-2xl bg-[#1B202B] border border-white/[0.12] overflow-hidden flex items-center justify-center text-emerald-400">
                            {brandAppIconUrl ? (
                              <img
                                src={brandAppIconUrl}
                                alt="Home screen app icon preview"
                                referrerPolicy="no-referrer"
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <Smartphone className="w-6 h-6 stroke-[1.7]" />
                            )}
                          </div>
                          <span className="text-[11px] text-[#E5E7EB] font-medium truncate max-w-full">
                            {(brandAppName.trim() ||
                              brandName.trim() ||
                              'Messages').slice(0, 12)}
                          </span>
                        </div>

                        <div className="min-w-0">
                          <p className="text-xs sm:text-sm font-medium text-[#F3F5F8]">
                            Home Screen App Icon
                          </p>
                          <p className="text-xs text-[#9CA3AF]">
                            Shown on phone home screen with your App Name when
                            installed
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => appIconInputRef.current?.click()}
                          className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs sm:text-sm font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <ImagePlus className="w-4 h-4 text-emerald-400" />
                          <span>
                            {brandAppIconUrl
                              ? 'Change App Icon'
                              : 'Upload App Icon'}
                          </span>
                        </button>

                        {brandAppIconUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              setBrandAppIconUrl('');
                              setBrandDirty(true);
                            }}
                            className="min-h-[40px] px-3 rounded-xl bg-white/[0.05] hover:bg-rose-500/15 hover:text-rose-300 text-xs font-medium text-[#9CA3AF] transition-colors whitespace-nowrap"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex justify-end pt-1">
                      <button
                        type="submit"
                        disabled={isSavingBrand}
                        className={`min-h-[44px] px-4 rounded-xl text-xs sm:text-sm font-semibold text-white flex items-center gap-2 transition-colors whitespace-nowrap ${
                          brandDirty
                            ? 'bg-[#0099FF] hover:bg-[#19A5FF]'
                            : 'bg-emerald-600 hover:bg-emerald-500'
                        }`}
                      >
                        <Check className="w-4 h-4" />
                        <span>
                          {isSavingBrand
                            ? 'Saving...'
                            : brandSaved
                              ? 'Saved on Hosting'
                              : 'Save Branding'}
                        </span>
                      </button>
                    </div>
                  </form>
                </section>
              )}

              {/* SECTION 7: HOSTING STORAGE & DATA RETENTION */}
              {activeSection === 'firebase' && (
                <div className="space-y-5">
                  {/* Live Hosting Server Status */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
                          <Database className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm font-semibold text-[#F3F5F8]">
                              Self-Hosted Server Storage
                            </h2>
                            <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-semibold text-emerald-300">
                              Live on Your Hosting
                            </span>
                            {storageStats?.runtime && (
                              <span className="px-2 py-0.5 rounded-md bg-white/[0.07] text-[11px] font-mono text-[#D1D5DB] uppercase">
                                {storageStats.runtime}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-[#9CA3AF] leading-relaxed">
                            All customer conversations, voice recordings, call
                            videos, gallery items, branding, and install records
                            are stored directly on your hosting server disk (
                            <code className="text-[#E5E7EB]">public_html/api/data</code>
                            ).
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={isLoadingStorageStats}
                        onClick={() => void loadHostingStorageStats()}
                        className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-50 text-xs font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${
                            isLoadingStorageStats ? 'animate-spin' : ''
                          }`}
                        />
                        <span>
                          {isLoadingStorageStats ? 'Refreshing...' : 'Refresh'}
                        </span>
                      </button>
                    </div>

                    <div className="rounded-xl bg-emerald-500/[0.08] border border-emerald-500/25 px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <p className="text-xs font-semibold text-emerald-300">
                          Unlimited Retention · Permanent Storage Active
                        </p>
                        <p className="text-xs text-[#9CA3AF]">
                          Automatic 24-hour customer chat &amp; media clearing
                          is permanently disabled across the server and browser
                          cache.
                        </p>
                      </div>
                      <span className="px-2.5 py-1 rounded-lg bg-emerald-500/20 text-[11px] font-semibold text-emerald-200 whitespace-nowrap self-start sm:self-center">
                        24h Auto-Delete: OFF
                      </span>
                    </div>

                    {storageStatsError && (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {storageStatsError}
                      </div>
                    )}
                  </section>

                  {/* Hosting Disk Usage Metrics */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-white/[0.08]">
                      <h2 className="text-sm font-semibold text-[#F3F5F8]">
                        Hosting Disk &amp; Record Breakdown
                      </h2>
                      <p className="mt-0.5 text-xs text-[#9CA3AF]">
                        Real-time usage from your hosting storage directory
                      </p>
                    </div>

                    <div className="p-4 grid grid-cols-2 sm:grid-cols-3 gap-3">
                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3.5">
                        <p className="text-xs text-[#9CA3AF]">Conversations</p>
                        <p className="mt-1.5 text-xl font-semibold text-[#F3F5F8] tabular-nums">
                          {storageStats ? storageStats.conversationsCount : '—'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3.5">
                        <p className="text-xs text-[#9CA3AF]">Total Messages</p>
                        <p className="mt-1.5 text-xl font-semibold text-[#F3F5F8] tabular-nums">
                          {storageStats ? storageStats.messagesCount : '—'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3.5">
                        <p className="text-xs text-[#9CA3AF]">
                          Media Files (Audio &amp; Video)
                        </p>
                        <p className="mt-1.5 text-xl font-semibold text-[#F3F5F8] tabular-nums">
                          {storageStats ? storageStats.mediaFilesCount : '—'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3.5">
                        <p className="text-xs text-[#9CA3AF]">
                          Total Storage Used
                        </p>
                        <p className="mt-1.5 text-xl font-semibold text-emerald-400 tabular-nums">
                          {storageStats
                            ? storageStats.totalDataBytes > 0
                              ? formatFileSize(storageStats.totalDataBytes)
                              : '0 KB'
                            : '—'}
                        </p>
                        {storageStats && (
                          <p className="mt-0.5 text-[11px] text-[#6B7280] tabular-nums">
                            Media:{' '}
                            {storageStats.totalMediaBytes > 0
                              ? formatFileSize(storageStats.totalMediaBytes)
                              : '0 KB'}
                          </p>
                        )}
                      </div>

                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3.5">
                        <p className="text-xs text-[#9CA3AF]">Gallery Videos</p>
                        <p className="mt-1.5 text-xl font-semibold text-[#F3F5F8] tabular-nums">
                          {storageStats ? storageStats.galleryCount : '—'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3.5">
                        <p className="text-xs text-[#9CA3AF]">App Installs</p>
                        <p className="mt-1.5 text-xl font-semibold text-[#F3F5F8] tabular-nums">
                          {storageStats ? storageStats.installsCount : '—'}
                        </p>
                      </div>
                    </div>
                  </section>

                  {/* Android FCM HTTP v1 Push Notification Status */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-3">
                    <div className="flex items-start gap-3">
                      <div className="w-9 h-9 rounded-xl bg-[#0099FF]/15 border border-[#0099FF]/25 flex items-center justify-center text-[#38BDF8] shrink-0">
                        <Bell className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h2 className="text-sm font-semibold text-[#F3F5F8]">
                            Android Push Notifications (FCM HTTP v1)
                          </h2>
                          <span
                            className={`text-xs font-semibold ${
                              fcmStatus?.configured
                                ? 'text-emerald-400'
                                : 'text-amber-300'
                            }`}
                          >
                            {fcmStatus
                              ? fcmStatus.configured
                                ? 'Service Account Connected'
                                : 'Credentials Needed'
                              : 'Checking...'}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-[#9CA3AF] leading-relaxed">
                          Admin replies automatically dispatch push alerts to
                          registered Android guest devices. Keep Firebase
                          Service Account JSON outside{' '}
                          <code className="text-[#E5E7EB]">public_html</code>.
                        </p>
                      </div>
                    </div>

                    {fcmStatusError ? (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {fcmStatusError}
                      </div>
                    ) : (
                      fcmStatus && (
                        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-1">
                          <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              Project ID
                            </p>
                            <p className="mt-1 text-xs font-mono text-[#F3F5F8] truncate">
                              {fcmStatus.projectId || 'Not set'}
                            </p>
                          </div>
                          <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              Config Source
                            </p>
                            <p className="mt-1 text-xs font-mono text-[#F3F5F8] truncate">
                              {fcmStatus.source || '—'}
                            </p>
                          </div>
                          <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              Customer Devices
                            </p>
                            <p className="mt-1 text-base font-semibold text-[#F3F5F8] tabular-nums">
                              {fcmStatus.registeredDevicesCount}
                            </p>
                          </div>
                          <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              Admin App Devices
                            </p>
                            <p className="mt-1 text-base font-semibold text-[#38BDF8] tabular-nums">
                              {fcmStatus.registeredAdminDevicesCount ?? 0}
                            </p>
                          </div>
                          <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3">
                            <p className="text-[11px] text-[#9CA3AF]">
                              Linked Chats
                            </p>
                            <p className="mt-1 text-base font-semibold text-[#F3F5F8] tabular-nums">
                              {fcmStatus.linkedConversationsCount}
                            </p>
                          </div>
                        </div>
                      )
                    )}
                  </section>

                  {/* External Admin Companion App API Keys & CORS */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-4">
                    <div className="flex items-start gap-3">
                      <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/25 flex items-center justify-center text-amber-400 shrink-0">
                        <KeyRound className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          External Admin App &amp; API Keys
                        </h2>
                        <p className="mt-1 text-xs text-[#9CA3AF] leading-relaxed">
                          Generate an API Key to connect a separate Admin
                          Companion App (built in AI Studio or APK) for full
                          remote inbox, video call control, blocking, and
                          instant push notifications.
                        </p>
                      </div>
                    </div>

                    {/* API Base URL */}
                    <div className="rounded-xl bg-[#0E1117] border border-white/[0.07] p-3 space-y-2">
                      <p className="text-[11px] font-medium text-[#9CA3AF]">
                        Server API Base URL (for your Admin App)
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[#12151C] border border-white/[0.06] text-xs font-mono text-[#E5E7EB] truncate">
                          {typeof window !== 'undefined'
                            ? window.location.origin
                            : serverApiOrigin}
                        </code>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopyText(
                              typeof window !== 'undefined'
                                ? window.location.origin
                                : serverApiOrigin,
                              'baseUrl',
                            )
                          }
                          className="min-h-[34px] px-3 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#E5E7EB] flex items-center gap-1.5 transition-colors shrink-0"
                        >
                          <Copy className="w-3.5 h-3.5 text-[#38BDF8]" />
                          <span>
                            {copiedHelperKey === 'baseUrl'
                              ? 'Copied!'
                              : 'Copy URL'}
                          </span>
                        </button>
                      </div>
                    </div>

                    {/* Generate New API Key */}
                    <form
                      onSubmit={(e) => void handleCreateAdminApiKey(e)}
                      className="flex flex-col sm:flex-row gap-2"
                    >
                      <input
                        type="text"
                        maxLength={64}
                        value={newApiKeyLabel}
                        onChange={(e) => setNewApiKeyLabel(e.target.value)}
                        placeholder="Key label (e.g. My Phone Admin App)"
                        aria-label="API key label"
                        className="flex-1 min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                      />
                      <button
                        type="submit"
                        disabled={isCreatingApiKey}
                        className="min-h-[42px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs sm:text-sm font-semibold text-white flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                      >
                        <KeyRound className="w-4 h-4" />
                        <span>
                          {isCreatingApiKey
                            ? 'Generating...'
                            : 'Generate API Key'}
                        </span>
                      </button>
                    </form>

                    {/* One-time Raw Key Reveal */}
                    {newlyCreatedRawKey && (
                      <div className="rounded-xl bg-amber-500/[0.12] border border-amber-500/35 p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-amber-200">
                            New Admin API Key (Save this now!)
                          </span>
                          <button
                            type="button"
                            onClick={() => setNewlyCreatedRawKey(null)}
                            className="text-xs text-amber-200/70 hover:text-amber-100"
                          >
                            Dismiss
                          </button>
                        </div>
                        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                          <code className="flex-1 px-3 py-2 rounded-lg bg-[#0B0D11] border border-amber-500/25 text-xs font-mono text-amber-100 break-all">
                            {newlyCreatedRawKey}
                          </code>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopyText(newlyCreatedRawKey, 'rawKey')
                            }
                            className="min-h-[38px] px-3.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-semibold text-black flex items-center justify-center gap-1.5 transition-colors shrink-0"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            <span>
                              {copiedHelperKey === 'rawKey'
                                ? 'Copied!'
                                : 'Copy Key'}
                            </span>
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Active API Keys List */}
                    <div className="space-y-2">
                      {adminApiKeys.length === 0 ? (
                        <p className="text-xs text-[#9CA3AF]">
                          No Admin API Keys created yet. Generate one above to
                          connect an external Admin App.
                        </p>
                      ) : (
                        adminApiKeys.map((k) => (
                          <div
                            key={k.id}
                            className="rounded-xl bg-[#0E1117] border border-white/[0.07] px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-semibold text-[#F3F5F8]">
                                  {k.label}
                                </span>
                                <code className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[11px] font-mono text-[#38BDF8]">
                                  {k.keyPrefix}
                                </code>
                              </div>
                              <p className="text-[11px] text-[#9CA3AF]">
                                Created{' '}
                                {new Date(k.createdAt).toLocaleDateString()}
                                {k.lastUsedAt
                                  ? ` · Last used ${formatTime(k.lastUsedAt)}`
                                  : ' · Not used yet'}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={revokingApiKeyId === k.id}
                              onClick={() => void handleRevokeAdminApiKey(k.id)}
                              className="min-h-[34px] px-3 rounded-lg bg-white/[0.05] hover:bg-rose-500/20 disabled:opacity-50 text-xs text-[#9CA3AF] hover:text-rose-300 flex items-center gap-1.5 transition-colors self-start sm:self-center shrink-0"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>
                                {revokingApiKeyId === k.id
                                  ? 'Revoking...'
                                  : 'Revoke'}
                              </span>
                            </button>
                          </div>
                        ))
                      )}
                    </div>

                    {/* Custom CORS Allowed Origins */}
                    <div className="pt-3 border-t border-white/[0.07] space-y-2.5">
                      <div>
                        <p className="text-xs font-semibold text-[#F3F5F8]">
                          Custom Allowed App Origins (CORS)
                        </p>
                        <p className="mt-0.5 text-[11px] text-[#9CA3AF] leading-relaxed">
                          AI Studio preview links (
                          <code className="text-[#E5E7EB]">*.run.app</code>) and{' '}
                          <code className="text-[#E5E7EB]">localhost</code> work
                          automatically. If you deploy your Admin App to a
                          custom domain, add its URL below.
                        </p>
                      </div>

                      {allowedCorsOrigins.length > 0 && (
                        <div className="space-y-1.5">
                          {allowedCorsOrigins.map((origin) => (
                            <div
                              key={origin}
                              className="rounded-lg bg-[#0E1117] border border-white/[0.07] px-3 py-2 flex items-center justify-between gap-2"
                            >
                              <code className="text-xs font-mono text-[#E5E7EB] truncate">
                                {origin}
                              </code>
                              <button
                                type="button"
                                disabled={isUpdatingCorsOrigins}
                                onClick={() =>
                                  void handleRemoveCorsOrigin(origin)
                                }
                                className="text-xs text-[#9CA3AF] hover:text-rose-300 px-2 py-1 rounded hover:bg-rose-500/15 transition-colors shrink-0"
                              >
                                Remove
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      <form
                        onSubmit={(e) => void handleAddCorsOrigin(e)}
                        className="flex flex-col sm:flex-row gap-2"
                      >
                        <input
                          type="url"
                          value={newCorsOriginInput}
                          onChange={(e) =>
                            setNewCorsOriginInput(e.target.value)
                          }
                          placeholder="https://my-admin-app.com"
                          aria-label="Custom allowed origin URL"
                          className="flex-1 min-h-[40px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-xs text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                        />
                        <button
                          type="submit"
                          disabled={isUpdatingCorsOrigins}
                          className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-50 text-xs font-medium text-[#F3F5F8] flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add Origin</span>
                        </button>
                      </form>
                    </div>

                    {apiKeyActionError && (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {apiKeyActionError}
                      </div>
                    )}
                    {apiKeyActionSuccess && (
                      <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                        {apiKeyActionSuccess}
                      </div>
                    )}
                  </section>

                  {/* Admin Google Sign-In & Authorized Emails */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-4">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          Admin Google Login &amp; Firebase Project
                        </h2>
                        <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-mono text-emerald-300">
                          {activeFirebaseConfig.projectId}
                        </span>
                      </div>
                      <p className="text-xs text-[#9CA3AF] leading-relaxed">
                        Manage which Google/Gmail accounts are allowed to sign in
                        to this admin panel. Changes are saved directly on your
                        hosting server.
                      </p>
                    </div>

                    <div className="space-y-2">
                      {authorizedAdminEmails.map((email) => {
                        const isCurrent =
                          authUser?.email?.toLowerCase() ===
                          email.toLowerCase();
                        return (
                          <div
                            key={email}
                            className="rounded-xl bg-[#0E1117] border border-white/[0.07] px-3 py-2.5 flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0 flex items-center gap-2">
                              <span className="text-xs font-medium text-[#F3F5F8] truncate">
                                {email}
                              </span>
                              {isCurrent && (
                                <span className="px-2 py-0.5 rounded-md bg-[#0099FF]/15 text-[10px] font-semibold text-[#38BDF8] shrink-0">
                                  Signed In
                                </span>
                              )}
                            </div>

                            {authorizedAdminEmails.length > 1 && (
                              <button
                                type="button"
                                disabled={isUpdatingAdminEmails}
                                onClick={() =>
                                  void handleRemoveAuthorizedAdminEmail(email)
                                }
                                aria-label={`Remove ${email}`}
                                className="min-h-[34px] px-2.5 rounded-lg bg-white/[0.05] hover:bg-rose-500/20 text-xs text-[#9CA3AF] hover:text-rose-300 flex items-center gap-1 transition-colors shrink-0"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>Remove</span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <form
                      onSubmit={(e) => void handleAddAuthorizedAdminEmail(e)}
                      className="flex flex-col sm:flex-row gap-2"
                    >
                      <input
                        type="email"
                        value={newAdminEmailInput}
                        onChange={(e) => setNewAdminEmailInput(e.target.value)}
                        placeholder="Add new admin Gmail (e.g. newname@gmail.com)"
                        aria-label="New admin Gmail address"
                        className="flex-1 min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3.5 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                      />
                      <button
                        type="submit"
                        disabled={isUpdatingAdminEmails}
                        className="min-h-[42px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs sm:text-sm font-semibold text-white flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Plus className="w-4 h-4" />
                        <span>
                          {isUpdatingAdminEmails
                            ? 'Saving...'
                            : 'Add Login Email'}
                        </span>
                      </button>
                    </form>

                    {adminEmailActionError && (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {adminEmailActionError}
                      </div>
                    )}
                    {adminEmailActionSuccess && (
                      <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                        {adminEmailActionSuccess}
                      </div>
                    )}

                    <div className="pt-2 border-t border-white/[0.07] space-y-2.5">
                      <p className="text-xs text-[#9CA3AF] leading-relaxed">
                        If you deploy on a custom domain, add this hostname in
                        Firebase Console →{' '}
                        <code className="text-[#E5E7EB]">
                          {activeFirebaseConfig.projectId}
                        </code>{' '}
                        → Authentication → Settings → Authorized domains:
                      </p>

                      <div className="flex flex-wrap items-center gap-2.5">
                        <code className="px-3 py-2 rounded-xl bg-[#0E1117] border border-white/[0.08] text-xs font-mono text-[#E5E7EB] break-all">
                          {typeof window !== 'undefined'
                            ? window.location.hostname
                            : ''}
                        </code>

                        <button
                          type="button"
                          onClick={() => void handleCopyHostname()}
                          className="min-h-[38px] px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-medium text-[#E5E7EB] flex items-center gap-1.5 transition-colors"
                        >
                          <Copy className="w-3.5 h-3.5 text-[#0099FF]" />
                          <span>
                            {copiedHelperKey === 'domain'
                              ? 'Domain Copied!'
                              : 'Copy App Domain'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </section>
                </div>
              )}
            </div>
          </main>
        </div>
      )}
    </motion.div>
  );
};
