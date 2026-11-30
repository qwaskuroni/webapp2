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
  ADMIN_EMAIL,
  activeFirebaseConfig,
  auth,
  googleProvider,
  isAdminUser,
  isFirebaseConfigured,
} from '../config/firebase';
import {
  activateFirebaseConnection,
  addFirebaseConnection,
  deleteFirebaseConnection,
  fetchFirebaseConnections,
  fetchFirestoreRulesText,
  getBundledFirestoreRulesText,
  loadCachedRegistry,
  parseFirebaseConfigSnippet,
  signInWithSavedFirebaseConnection,
  testFirebaseConnection,
  type ConnectionTestResult,
  type FirebaseConnectionProfile,
  type FirebaseConnectionsRegistry,
} from '../services/firebaseConnections';
import {
  captureVideoThumbnail,
  compressAppIconPngForFirestore,
  compressLogoForFirestore,
  resolveFirestoreVideoUrl,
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
  BrandProfile,
  ChatMessage,
  ConversationSummary,
  PwaInstallRecord,
  SequenceKey,
  ServerCleanupReport,
  VideoGalleryItem,
  WelcomeCallConfig,
  WelcomeConfig,
} from '../types/chat';
import {AutoReplySetupCard} from './AutoReplySetupCard';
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
  | 'autoReplies'
  | 'welcomeCall'
  | 'videoGallery'
  | 'postCode'
  | 'branding'
  | 'firebase';

type InboxFilter = 'all' | 'unread' | 'codes';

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
  const [fallbackAuthSession, setFallbackAuthSession] = useState<{
    user: User;
    idToken: string;
    projectId: string;
  } | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);

  // Multi-Firebase Connections state
  const [fbRegistry, setFbRegistry] = useState<FirebaseConnectionsRegistry>(() =>
    loadCachedRegistry(),
  );
  const [fbTestResults, setFbTestResults] = useState<
    Record<string, ConnectionTestResult>
  >({});
  const [testingConnId, setTestingConnId] = useState<string | null>(null);
  const [switchingConnId, setSwitchingConnId] = useState<string | null>(null);
  const [deletingConnId, setDeletingConnId] = useState<string | null>(null);
  const [fbActionError, setFbActionError] = useState<string | null>(null);
  const [fbActionSuccess, setFbActionSuccess] = useState<string | null>(null);
  const [snippetInput, setSnippetInput] = useState('');
  const [newConnLabel, setNewConnLabel] = useState('');
  const [newConnProjectId, setNewConnProjectId] = useState('');
  const [newConnDatabaseId, setNewConnDatabaseId] = useState('(default)');
  const [newConnApiKey, setNewConnApiKey] = useState('');
  const [newConnAuthDomain, setNewConnAuthDomain] = useState('');
  const [newConnAppId, setNewConnAppId] = useState('');
  const [newConnStorageBucket, setNewConnStorageBucket] = useState('');
  const [newConnSenderId, setNewConnSenderId] = useState('');
  const [newConnMeasurementId, setNewConnMeasurementId] = useState('');
  const [newConnDraftTest, setNewConnDraftTest] =
    useState<ConnectionTestResult | null>(null);
  const [isTestingDraft, setIsTestingDraft] = useState(false);
  const [isSavingNewConn, setIsSavingNewConn] = useState(false);
  const [copiedHelperKey, setCopiedHelperKey] = useState<
    'domain' | 'rules' | null
  >(null);
  const [showRulesPreview, setShowRulesPreview] = useState(false);
  const [standbyAdminTokens, setStandbyAdminTokens] = useState<
    Record<string, string>
  >({});
  const [cleanupReport, setCleanupReport] =
    useState<ServerCleanupReport | null>(null);
  const [isRunningCleanup, setIsRunningCleanup] = useState(false);
  const [cleaningStandbyId, setCleaningStandbyId] = useState<string | null>(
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

  const threadBottomRef = useRef<HTMLDivElement | null>(null);

  const effectiveAdminUser = authUser ?? fallbackAuthSession?.user ?? null;
  const isAdmin =
    isAdminUser(authUser) || isAdminUser(fallbackAuthSession?.user ?? null);
  const firebaseReady = isFirebaseConfigured();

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
    });
    void fetchFirebaseConnections().then((registry) => {
      setFbRegistry(registry);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    void fetchFirebaseConnections().then((registry) => {
      setFbRegistry(registry);
    });
  }, [isAdmin]);

  // Load conversations and saved auto-reply/video setups from Firebase
  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    const service = getMessagingService();
    setFirebaseLoadError(null);
    setWelcomeCallLoadState('loading');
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

  useEffect(() => {
    if (!isAdmin) return;
    if (reloadNonce > 0) {
      void loadVideoGallery(true);
      return;
    }
    if (galleryLoadState === 'idle') {
      void loadVideoGallery(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, reloadNonce]);

  // Subscribe to selected customer thread in real time
  useEffect(() => {
    if (!isAdmin || !selectedSessionId) {
      setThreadMessages([]);
      return;
    }

    const service = getMessagingService();
    const unsubMessages = service.subscribeConversationMessages(
      selectedSessionId,
      (msgs) => {
        setThreadMessages(msgs);
        window.requestAnimationFrame(() => {
          threadBottomRef.current?.scrollIntoView({behavior: 'smooth'});
        });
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
  }, [selectedSessionId]);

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

  const getAdminIdToken = async (): Promise<string> => {
    if (auth.currentUser && isAdminUser(auth.currentUser)) {
      return auth.currentUser.getIdToken();
    }
    if (fallbackAuthSession?.idToken) {
      return fallbackAuthSession.idToken;
    }
    throw new Error('Please sign in with your authorized admin Google account.');
  };

  const handleFallbackSignIn = async (profile: FirebaseConnectionProfile) => {
    setAuthError(null);
    setIsSigningIn(true);
    try {
      const session = await signInWithSavedFirebaseConnection(profile);
      setFallbackAuthSession({
        user: session.user,
        idToken: session.idToken,
        projectId: profile.projectId,
      });
      setStandbyAdminTokens((prev) => ({
        ...prev,
        [profile.projectId]: session.idToken,
      }));
      setActiveSection('firebase');
    } catch (err) {
      setAuthError(
        err instanceof Error
          ? err.message
          : 'Fallback Google sign-in failed.',
      );
    } finally {
      setIsSigningIn(false);
    }
  };

  const buildCleanupAuthTokens = async (): Promise<Record<string, string>> => {
    const tokens: Record<string, string> = {...standbyAdminTokens};
    if (auth.currentUser && isAdminUser(auth.currentUser)) {
      try {
        tokens[activeFirebaseConfig.projectId] =
          await auth.currentUser.getIdToken();
      } catch {
        // Ignore token fetch errors
      }
    }
    if (fallbackAuthSession?.projectId && fallbackAuthSession?.idToken) {
      tokens[fallbackAuthSession.projectId] = fallbackAuthSession.idToken;
    }
    return tokens;
  };

  const runMultiServerCleanup = async (
    force: boolean,
    extraTokens?: Record<string, string>,
  ) => {
    if (force) {
      setIsRunningCleanup(true);
      setFbActionError(null);
    }
    try {
      const tokens = {
        ...(await buildCleanupAuthTokens()),
        ...(extraTokens ?? {}),
      };
      const report =
        await getMessagingService().purgeExpiredConversationsAllServers({
          force,
          authTokensByProject: tokens,
        });
      setCleanupReport(report);
      if (force) {
        setFbActionSuccess(
          `24-hour cleanup finished: ${report.totalDeletedConversations} expired conversations (${report.totalDeletedMessages} messages) deleted.`,
        );
      }
    } catch (err) {
      if (force) {
        setFbActionError(
          err instanceof Error
            ? err.message
            : 'Failed to clean expired conversations.',
        );
      }
    } finally {
      if (force) {
        setIsRunningCleanup(false);
      }
    }
  };

  const handleVerifyAndCleanStandbyServer = async (
    conn: FirebaseConnectionProfile,
  ) => {
    setCleaningStandbyId(conn.id);
    setFbActionError(null);
    setFbActionSuccess(null);
    try {
      const session = await signInWithSavedFirebaseConnection(conn);
      setStandbyAdminTokens((prev) => ({
        ...prev,
        [conn.projectId]: session.idToken,
      }));
      await runMultiServerCleanup(true, {[conn.projectId]: session.idToken});
    } catch (err) {
      setFbActionError(
        err instanceof Error
          ? err.message
          : `Could not verify admin access for ${conn.projectId}.`,
      );
    } finally {
      setCleaningStandbyId(null);
    }
  };

  useEffect(() => {
    if (!isAdmin) return;
    void runMultiServerCleanup(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, fallbackAuthSession?.projectId]);

  const handleSignOut = async () => {
    await signOut(auth).catch(() => {});
    setFallbackAuthSession(null);
    setStandbyAdminTokens({});
    setConversations([]);
    setSelectedSessionId(null);
    setThreadMessages([]);
  };

  const handleParseConfigSnippet = (rawText: string) => {
    setSnippetInput(rawText);
    const parsed = parseFirebaseConfigSnippet(rawText);
    if (parsed.projectId) {
      setNewConnProjectId(parsed.projectId);
      if (!newConnLabel.trim()) {
        setNewConnLabel(parsed.label || `Firebase (${parsed.projectId})`);
      }
      if (!parsed.authDomain) {
        setNewConnAuthDomain(`${parsed.projectId}.firebaseapp.com`);
      }
    }
    if (parsed.label) setNewConnLabel(parsed.label);
    if (parsed.apiKey) setNewConnApiKey(parsed.apiKey);
    if (parsed.authDomain) setNewConnAuthDomain(parsed.authDomain);
    if (parsed.appId) setNewConnAppId(parsed.appId);
    if (parsed.firestoreDatabaseId) {
      setNewConnDatabaseId(parsed.firestoreDatabaseId);
    }
    if (parsed.storageBucket) setNewConnStorageBucket(parsed.storageBucket);
    if (parsed.messagingSenderId) setNewConnSenderId(parsed.messagingSenderId);
    if (parsed.measurementId) setNewConnMeasurementId(parsed.measurementId);
    setNewConnDraftTest(null);
    setFbActionError(null);
  };

  const handleTestSavedConnection = async (
    profile: FirebaseConnectionProfile,
  ) => {
    setTestingConnId(profile.id);
    setFbActionError(null);
    try {
      const result = await testFirebaseConnection(profile);
      setFbTestResults((prev) => ({...prev, [profile.id]: result}));
    } finally {
      setTestingConnId(null);
    }
  };

  const handleActivateConnection = async (
    profile: FirebaseConnectionProfile,
  ) => {
    setSwitchingConnId(profile.id);
    setFbActionError(null);
    setFbActionSuccess(null);
    try {
      const token = await getAdminIdToken();
      const updated = await activateFirebaseConnection(
        profile.id,
        token,
        profile,
      );
      setFbRegistry(updated);
      setFbActionSuccess(
        `Switched active Firebase to "${profile.projectId}". Reloading app...`,
      );
      window.setTimeout(() => {
        window.location.reload();
      }, 650);
    } catch (err) {
      setFbActionError(
        err instanceof Error
          ? err.message
          : 'Failed to switch Firebase connection.',
      );
      setSwitchingConnId(null);
    }
  };

  const handleDeleteSavedConnection = async (
    profile: FirebaseConnectionProfile,
  ) => {
    setDeletingConnId(profile.id);
    setFbActionError(null);
    setFbActionSuccess(null);
    try {
      const token = await getAdminIdToken();
      const updated = await deleteFirebaseConnection(profile.id, token);
      setFbRegistry(updated);
      setFbActionSuccess(`Removed "${profile.label}" from saved connections.`);
    } catch (err) {
      setFbActionError(
        err instanceof Error
          ? err.message
          : 'Failed to remove Firebase connection.',
      );
    } finally {
      setDeletingConnId(null);
    }
  };

  const handleTestDraftConnection = async () => {
    const projectId = newConnProjectId.trim();
    const apiKey = newConnApiKey.trim();
    const appId = newConnAppId.trim();
    const authDomain =
      newConnAuthDomain.trim() ||
      (projectId ? `${projectId}.firebaseapp.com` : '');
    const firestoreDatabaseId = newConnDatabaseId.trim() || '(default)';

    if (!projectId || !apiKey || !appId || !authDomain) {
      setFbActionError(
        'Please fill in Project ID, API Key, Auth Domain, and App ID first.',
      );
      return;
    }

    setFbActionError(null);
    setIsTestingDraft(true);
    try {
      const result = await testFirebaseConnection({
        projectId,
        apiKey,
        appId,
        authDomain,
        firestoreDatabaseId,
        storageBucket: newConnStorageBucket.trim(),
        messagingSenderId: newConnSenderId.trim(),
        measurementId: newConnMeasurementId.trim(),
      });
      setNewConnDraftTest(result);
    } finally {
      setIsTestingDraft(false);
    }
  };

  const handleSaveNewConnection = async (activateImmediately: boolean) => {
    const projectId = newConnProjectId.trim();
    const apiKey = newConnApiKey.trim();
    const appId = newConnAppId.trim();
    const authDomain =
      newConnAuthDomain.trim() ||
      (projectId ? `${projectId}.firebaseapp.com` : '');
    const firestoreDatabaseId = newConnDatabaseId.trim() || '(default)';
    const label =
      newConnLabel.trim() || (projectId ? `Firebase (${projectId})` : '');

    if (!projectId || !apiKey || !appId || !authDomain) {
      setFbActionError(
        'Project ID, API Key, Auth Domain, and App ID are required.',
      );
      return;
    }

    setFbActionError(null);
    setFbActionSuccess(null);
    setIsSavingNewConn(true);
    try {
      const token = await getAdminIdToken();
      const updated = await addFirebaseConnection(
        {
          label,
          projectId,
          apiKey,
          appId,
          authDomain,
          firestoreDatabaseId,
          storageBucket: newConnStorageBucket.trim(),
          messagingSenderId: newConnSenderId.trim(),
          measurementId: newConnMeasurementId.trim(),
        },
        token,
        activateImmediately,
      );
      setFbRegistry(updated);
      setSnippetInput('');
      setNewConnLabel('');
      setNewConnProjectId('');
      setNewConnDatabaseId('(default)');
      setNewConnApiKey('');
      setNewConnAuthDomain('');
      setNewConnAppId('');
      setNewConnStorageBucket('');
      setNewConnSenderId('');
      setNewConnMeasurementId('');
      setNewConnDraftTest(null);

      if (activateImmediately) {
        setFbActionSuccess(
          `Connected & switched to "${projectId}". Reloading app...`,
        );
        window.setTimeout(() => {
          window.location.reload();
        }, 650);
      } else {
        setFbActionSuccess(
          `Saved "${label}" to your standby Firebase connections.`,
        );
      }
    } catch (err) {
      setFbActionError(
        err instanceof Error
          ? err.message
          : 'Failed to save new Firebase connection.',
      );
    } finally {
      setIsSavingNewConn(false);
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

  const handleCopyHostname = async () => {
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    if (!host) return;
    const copied = copyTextSynchronously(host);
    if (!copied && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(host).catch(() => {});
    }
    setCopiedHelperKey('domain');
    window.setTimeout(() => setCopiedHelperKey(null), 2000);
  };

  const handleCopyFirestoreRules = async () => {
    setFbActionError(null);
    try {
      const bundled = getBundledFirestoreRulesText();
      const rules = bundled || (await fetchFirestoreRulesText());
      let copied = false;
      if (navigator.clipboard?.writeText && bundled) {
        try {
          await navigator.clipboard.writeText(rules);
          copied = true;
        } catch {
          copied = copyTextSynchronously(rules);
        }
      } else {
        copied = copyTextSynchronously(rules);
        if (!copied && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(rules);
          copied = true;
        }
      }
      if (!copied) {
        setShowRulesPreview(true);
        throw new Error(
          'Clipboard blocked by browser. Tap "View Rules" below to select and copy manually.',
        );
      }
      setCopiedHelperKey('rules');
      window.setTimeout(() => setCopiedHelperKey(null), 2500);
    } catch (err) {
      setShowRulesPreview(true);
      setFbActionError(
        err instanceof Error
          ? err.message
          : 'Could not copy firestore.rules. Use the Rules box below to copy manually.',
      );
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

  const uploadAndRegisterGalleryVideo = async (
    file: File,
    onProgress?: (pct: number) => void,
    idPrefix = 'galvid',
  ): Promise<{item: VideoGalleryItem; localUrl: string}> => {
    if (!file.type.startsWith('video/')) {
      throw new Error('Please select a valid video file (MP4, WebM, MOV).');
    }
    if (file.size > 95 * 1024 * 1024) {
      throw new Error('Video file is too large (max ~95 MB for Firebase).');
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
      setGallerySuccessMsg('Video removed from Gallery & Firebase.');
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

  const totalUnread = useMemo(
    () => conversations.reduce((sum, c) => sum + c.unreadByAdmin, 0),
    [conversations],
  );

  const pendingCodeConvs = useMemo(
    () => conversations.filter((c) => c.codeStatus === 'pending'),
    [conversations],
  );

  const codeConvsCount = useMemo(
    () =>
      conversations.filter((c) => c.submittedCode || c.codeStatus !== 'none')
        .length,
    [conversations],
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
    return conversations.filter((conv) => {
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
  }, [conversations, inboxFilter, inboxSearch]);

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
        totalUnread > 0
          ? `${totalUnread} unread`
          : conversations.length > 0
            ? `${conversations.length}`
            : undefined,
      highlight: totalUnread > 0,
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
      id: 'branding',
      label: 'Branding & Icon',
      description: 'Header name, app name, logo & icon',
      icon: Palette,
    },
    {
      id: 'firebase',
      label: 'Firebase Connections',
      description: 'Multiple projects & quota switch',
      icon: Database,
      meta: `${fbRegistry.connections.length}`,
      highlight: Boolean(
        firebaseLoadError &&
          (firebaseLoadError.includes('Quota exceeded') ||
            firebaseLoadError.includes('resource-exhausted')),
      ),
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
      {!authReady ? (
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
                messages, auto-replies, video calls, and Firebase connections.
              </p>
              <p className="mt-2 text-[11px] text-[#6B7280] font-mono">
                Active Project: {activeFirebaseConfig.projectId}
              </p>
              <p className="mt-0.5 text-[11px] text-[#6B7280]">
                Authorized Admin: {ADMIN_EMAIL}
              </p>
            </div>

            {authUser && !isAdmin && (
              <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 p-3 text-xs text-amber-200 space-y-2">
                <p>
                  Signed in as <strong>{authUser.email}</strong>, which is not
                  the authorized admin ({ADMIN_EMAIL}).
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
                {fbRegistry.connections.some(
                  (c) => c.projectId !== activeFirebaseConfig.projectId,
                ) && (
                  <div className="pt-2 border-t border-rose-500/20 space-y-1.5">
                    <p className="text-[11px] text-rose-100/90">
                      Need to switch Firebase? Sign in via a previously
                      configured connection:
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {fbRegistry.connections
                        .filter(
                          (c) => c.projectId !== activeFirebaseConfig.projectId,
                        )
                        .map((conn) => (
                          <button
                            key={conn.id}
                            type="button"
                            disabled={isSigningIn}
                            onClick={() => void handleFallbackSignIn(conn)}
                            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-medium text-white transition-colors"
                          >
                            Use {conn.projectId}
                          </button>
                        ))}
                    </div>
                  </div>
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
                  {effectiveAdminUser?.email || ADMIN_EMAIL}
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
                      {effectiveAdminUser?.email || ADMIN_EMAIL}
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
                          {firebaseLoadError.includes('Quota exceeded') ||
                          firebaseLoadError.includes('resource-exhausted')
                            ? 'Firebase Daily Quota Exceeded'
                            : firebaseLoadError.includes(
                                  'Missing or insufficient permissions',
                                ) ||
                                firebaseLoadError.includes('permission-denied')
                              ? 'Firebase Rules Blocked Loading Data'
                              : 'Failed to Load Saved Data from Firebase'}
                        </p>
                        <p className="text-xs text-rose-100/85 leading-relaxed">
                          {firebaseLoadError.includes('Quota exceeded') ||
                          firebaseLoadError.includes('resource-exhausted')
                            ? `Project "${activeFirebaseConfig.projectId}" reached its daily Firestore quota. Switch to another Firebase connection below or add a new project.`
                            : firebaseLoadError.includes(
                                  'Missing or insufficient permissions',
                                ) ||
                                firebaseLoadError.includes('permission-denied')
                              ? `Firestore Security Rules on "${activeFirebaseConfig.projectId}" (${activeFirebaseConfig.firestoreDatabaseId}) are blocking read access. Publish firestore.rules in Firebase Console under ${ADMIN_EMAIL}.`
                              : firebaseLoadError}
                        </p>
                        {firebaseLoadError.includes(
                          'Free daily read units per project',
                        ) && (
                          <p className="text-[11px] text-rose-200/90 break-all">
                            Console:{' '}
                            {`https://console.firebase.google.com/project/${activeFirebaseConfig.projectId}/firestore/databases/${activeFirebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {(firebaseLoadError.includes(
                        'Missing or insufficient permissions',
                      ) ||
                        firebaseLoadError.includes('permission-denied')) && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleCopyFirestoreRules()}
                            className="min-h-[38px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1.5 shrink-0 transition-colors whitespace-nowrap"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            <span>
                              {copiedHelperKey === 'rules'
                                ? 'Rules Copied!'
                                : 'Copy firestore.rules'}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setShowRulesPreview((prev) => !prev)
                            }
                            className="min-h-[38px] px-3 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1.5 shrink-0 transition-colors whitespace-nowrap"
                          >
                            <span>
                              {showRulesPreview ? 'Hide Rules' : 'View Rules'}
                            </span>
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => selectSection('firebase')}
                        className="min-h-[38px] px-3 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] text-xs font-semibold text-white flex items-center gap-1.5 shrink-0 transition-colors whitespace-nowrap"
                      >
                        <Database className="w-3.5 h-3.5" />
                        <span>Switch Firebase</span>
                      </button>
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
                  {showRulesPreview && (
                    <div className="mt-3 pt-3 border-t border-rose-500/25 space-y-2">
                      <p className="text-[11px] text-rose-100/90">
                        Paste all of this into Firebase Console → Firestore Database → Rules → Publish (admin: {ADMIN_EMAIL}):
                      </p>
                      <textarea
                        readOnly
                        rows={7}
                        value={getBundledFirestoreRulesText()}
                        onFocus={(e) => e.currentTarget.select()}
                        className="w-full rounded-xl bg-[#0B0D11] border border-white/10 p-2.5 text-[11px] font-mono text-[#E5E7EB]"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* SECTION 1: OVERVIEW */}
              {activeSection === 'overview' && (
                <div className="space-y-6">
                  {/* Status Summary Grid */}
                  <section
                    aria-label="Workspace overview"
                    className="grid grid-cols-2 sm:grid-cols-4 gap-3"
                  >
                    <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4">
                      <p className="text-xs text-[#9CA3AF]">Customers</p>
                      <p className="mt-1.5 text-2xl font-semibold text-[#F3F5F8] tabular-nums">
                        {conversations.length}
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
                      <p className="text-xs text-[#9CA3AF]">App Installs</p>
                      <p className="mt-1.5 text-2xl font-semibold text-emerald-400 tabular-nums">
                        {pwaInstalls.length}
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
                            their device ({firebaseReady ? 'Connected' : 'Pending'} ·{' '}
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
                        Publish the updated Firestore rules to view install
                        analytics ({installsError}).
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
                    <div className="flex items-center gap-1 p-1 rounded-xl bg-[#0B0D11] border border-white/[0.07] self-start">
                      {(
                        [
                          {id: 'all', label: `All (${conversations.length})`},
                          {id: 'unread', label: `Unread (${totalUnread})`},
                          {
                            id: 'codes',
                            label: `Codes (${codeConvsCount})`,
                          },
                        ] as Array<{id: InboxFilter; label: string}>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setInboxFilter(tab.id)}
                          className={`min-h-[34px] px-3 rounded-lg text-xs font-medium tabular-nums whitespace-nowrap shrink-0 transition-colors ${
                            inboxFilter === tab.id
                              ? 'bg-[#1D2330] text-[#F3F5F8]'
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
                      No customer messages in Firebase yet.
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
                            No conversations match this filter.
                          </div>
                        ) : (
                          filteredConversations.map((conv) => {
                            const isSelected =
                              conv.sessionId === selectedSessionId;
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
                                  </div>
                                  <p className="mt-1 text-xs text-[#9CA3AF] truncate">
                                    {conv.lastMessageText || 'Empty'}
                                  </p>
                                  {conv.lastCallType && (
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
                                  {conv.unreadByAdmin > 0 && (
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
                            <div className="px-4 py-3 border-b border-white/[0.08] bg-[#101319] flex items-center justify-between gap-3">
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
                                  <p className="text-sm font-semibold text-[#F3F5F8] truncate">
                                    {selectedConv.customerLabel}
                                  </p>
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
                            <div className="flex-1 min-h-[260px] max-h-[380px] overflow-y-auto chat-scroll p-4 space-y-3">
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
                        Loading welcome call settings from Firebase...
                      </div>
                    ) : welcomeCallLoadState === 'error' ? (
                      <div className="py-5 text-center text-xs sm:text-sm text-rose-300">
                        Could not load saved welcome video from Firebase. Check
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
                              Saved in Firebase · Duration{' '}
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
                            ? 'Loading saved welcome video from Firebase...'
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
                                ? 'Uploading to Firebase...'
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
                            ? 'Saving to Firebase...'
                            : callSaved
                              ? 'Saved to Firebase'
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
                          Open Firebase Connections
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
                            Loading video stream from Firebase...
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

              {/* SECTION 6: BRANDING, PROFILE LOGO & HOME SCREEN APP ICON */}
              {activeSection === 'branding' && (
                <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                  <div className="px-4 py-3.5 border-b border-white/[0.08]">
                    <h2 className="text-sm font-semibold text-[#F3F5F8]">
                      Header Name, Profile Logo &amp; App Icon
                    </h2>
                    <p className="mt-0.5 text-xs text-[#9CA3AF]">
                      Saved in Firebase for the chat header and the Add to Home
                      Screen app icon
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
                              ? 'Saved to Firebase'
                              : 'Save Branding'}
                        </span>
                      </button>
                    </div>
                  </form>
                </section>
              )}

              {/* SECTION 7: MULTI-FIREBASE CONNECTIONS & QUOTA SWITCHER */}
              {activeSection === 'firebase' && (
                <div className="space-y-5">
                  {/* Active Connection Banner */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
                          <Database className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm font-semibold text-[#F3F5F8]">
                              Active Firebase Connection
                            </h2>
                            <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-semibold text-emerald-300">
                              Live Now
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-[#9CA3AF] font-mono break-all">
                            {activeFirebaseConfig.projectId} · DB:{' '}
                            {activeFirebaseConfig.firestoreDatabaseId}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={testingConnId === fbRegistry.activeId}
                          onClick={() =>
                            void handleTestSavedConnection(
                              fbRegistry.activeConfig,
                            )
                          }
                          className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-50 text-xs font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${
                              testingConnId === fbRegistry.activeId
                                ? 'animate-spin'
                                : ''
                            }`}
                          />
                          <span>
                            {testingConnId === fbRegistry.activeId
                              ? 'Testing...'
                              : 'Test Active'}
                          </span>
                        </button>
                      </div>
                    </div>

                    {fbActionError && (
                      <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                        {fbActionError}
                      </div>
                    )}
                    {fbActionSuccess && (
                      <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                        {fbActionSuccess}
                      </div>
                    )}
                  </section>

                  {/* Saved Connections List */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          Saved Firebase Connections ({fbRegistry.connections.length})
                        </h2>
                        <p className="mt-0.5 text-xs text-[#9CA3AF]">
                          Switch immediately to any standby Firebase project when
                          the current project&apos;s quota runs out.
                        </p>
                      </div>
                    </div>

                    <div className="divide-y divide-white/[0.06]">
                      {fbRegistry.connections.map((conn) => {
                        const isActive =
                          conn.id === fbRegistry.activeId ||
                          (conn.projectId === activeFirebaseConfig.projectId &&
                            conn.firestoreDatabaseId ===
                              activeFirebaseConfig.firestoreDatabaseId);
                        const testResult = fbTestResults[conn.id];
                        const isTesting = testingConnId === conn.id;
                        const isSwitching = switchingConnId === conn.id;
                        const isDeleting = deletingConnId === conn.id;

                        return (
                          <div
                            key={conn.id}
                            className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                              isActive ? 'bg-emerald-500/[0.04]' : ''
                            }`}
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-semibold text-[#F3F5F8] truncate">
                                  {conn.label}
                                </span>
                                {isActive ? (
                                  <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 text-[11px] font-semibold text-emerald-300">
                                    Active
                                  </span>
                                ) : (
                                  <span className="px-2 py-0.5 rounded-md bg-white/[0.06] text-[11px] font-medium text-[#9CA3AF]">
                                    Standby
                                  </span>
                                )}
                                {testResult && (
                                  <span
                                    className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${
                                      testResult.status === 'healthy'
                                        ? 'bg-emerald-500/15 text-emerald-300'
                                        : testResult.status ===
                                            'permission_denied'
                                          ? 'bg-amber-500/15 text-amber-300'
                                          : 'bg-rose-500/15 text-rose-300'
                                    }`}
                                  >
                                    {testResult.status === 'healthy'
                                      ? `Healthy · ${testResult.latencyMs}ms`
                                      : testResult.status === 'quota_exceeded'
                                        ? 'Quota Exceeded'
                                        : testResult.status ===
                                            'permission_denied'
                                          ? 'Rules Needed'
                                          : testResult.status === 'offline'
                                            ? 'Offline'
                                            : 'Error'}
                                  </span>
                                )}
                              </div>

                              <p className="text-xs text-[#9CA3AF] font-mono break-all">
                                Project: {conn.projectId} · DB:{' '}
                                {conn.firestoreDatabaseId || '(default)'}
                              </p>
                              {testResult && (
                                <p className="text-[11px] text-[#9CA3AF]">
                                  {testResult.message}
                                </p>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <button
                                type="button"
                                disabled={isTesting}
                                onClick={() =>
                                  void handleTestSavedConnection(conn)
                                }
                                className="min-h-[38px] px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] disabled:opacity-50 text-xs font-medium text-[#E5E7EB] transition-colors whitespace-nowrap"
                              >
                                {isTesting ? 'Testing...' : 'Test'}
                              </button>

                              {!isActive && (
                                <>
                                  <button
                                    type="button"
                                    disabled={isSwitching}
                                    onClick={() =>
                                      void handleActivateConnection(conn)
                                    }
                                    className="min-h-[38px] px-3.5 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs font-semibold text-white flex items-center gap-1.5 transition-colors whitespace-nowrap"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    <span>
                                      {isSwitching
                                        ? 'Switching...'
                                        : 'Switch to This'}
                                    </span>
                                  </button>

                                  {fbRegistry.connections.length > 1 && (
                                    <button
                                      type="button"
                                      disabled={isDeleting}
                                      onClick={() =>
                                        void handleDeleteSavedConnection(conn)
                                      }
                                      aria-label={`Delete ${conn.label}`}
                                      className="min-h-[38px] min-w-[38px] rounded-xl bg-white/[0.05] hover:bg-rose-500/20 text-[#9CA3AF] hover:text-rose-300 flex items-center justify-center transition-colors"
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  {/* 24-Hour Auto-Delete & Server Quota Cleanup */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-2.5">
                        <Clock className="w-4 h-4 text-[#0099FF] mt-0.5 shrink-0" />
                        <div>
                          <h2 className="text-sm font-semibold text-[#F3F5F8]">
                            24-Hour Auto-Delete Across All Servers
                          </h2>
                          <p className="mt-0.5 text-xs text-[#9CA3AF]">
                            Customer messages &amp; conversations older than 24
                            hours are automatically removed from every server
                            and local cache. Admin setups &amp; install stats
                            are kept.
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={isRunningCleanup}
                        onClick={() => void runMultiServerCleanup(true)}
                        className="min-h-[38px] px-3.5 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-50 text-xs font-semibold text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                        <span>
                          {isRunningCleanup
                            ? 'Cleaning...'
                            : 'Clean 24h History Now'}
                        </span>
                      </button>
                    </div>

                    {cleanupReport && cleanupReport.results.length > 0 && (
                      <div className="divide-y divide-white/[0.06]">
                        {cleanupReport.results.map((res) => {
                          const matchingConn = fbRegistry.connections.find(
                            (c) => c.projectId === res.projectId,
                          );
                          const isVerifying =
                            matchingConn !== undefined &&
                            cleaningStandbyId === matchingConn.id;
                          return (
                            <div
                              key={`${res.projectId}_${res.label}`}
                              className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs font-semibold text-[#F3F5F8] truncate">
                                    {res.label}
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${
                                      res.status === 'cleaned'
                                        ? 'bg-emerald-500/15 text-emerald-300'
                                        : res.status === 'skipped_recent'
                                          ? 'bg-white/[0.07] text-[#9CA3AF]'
                                          : res.status === 'auth_needed'
                                            ? 'bg-amber-500/15 text-amber-300'
                                            : 'bg-rose-500/15 text-rose-300'
                                    }`}
                                  >
                                    {res.status === 'cleaned'
                                      ? `Cleaned (${res.deletedConversations} chats / ${res.deletedMessages} msgs)`
                                      : res.status === 'skipped_recent'
                                        ? 'Checked Recently'
                                        : res.status === 'auth_needed'
                                          ? 'Sign In to Clean Standby'
                                          : 'Cleanup Error'}
                                  </span>
                                </div>
                                <p className="mt-0.5 text-[11px] text-[#9CA3AF] font-mono break-all">
                                  {res.projectId}
                                </p>
                                {res.error && (
                                  <p className="mt-0.5 text-[11px] text-rose-300">
                                    {res.error}
                                  </p>
                                )}
                              </div>

                              {res.status === 'auth_needed' && matchingConn && (
                                <button
                                  type="button"
                                  disabled={isVerifying || isRunningCleanup}
                                  onClick={() =>
                                    void handleVerifyAndCleanStandbyServer(
                                      matchingConn,
                                    )
                                  }
                                  className="min-h-[34px] px-3 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-xs font-medium text-amber-200 whitespace-nowrap shrink-0 transition-colors"
                                >
                                  {isVerifying
                                    ? 'Verifying...'
                                    : 'Verify & Clean'}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Add New Firebase Connection */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center gap-2.5">
                      <Plus className="w-4 h-4 text-[#0099FF]" />
                      <div>
                        <h2 className="text-sm font-semibold text-[#F3F5F8]">
                          Add New Firebase Connection
                        </h2>
                        <p className="mt-0.5 text-xs text-[#9CA3AF]">
                          Paste your Firebase Web Config snippet from Firebase
                          Console or enter the fields manually.
                        </p>
                      </div>
                    </div>

                    <div className="p-4 space-y-4">
                      <div>
                        <label
                          htmlFor="fb-snippet-input"
                          className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                        >
                          Quick Paste Firebase Config (JS snippet or JSON)
                        </label>
                        <textarea
                          id="fb-snippet-input"
                          rows={4}
                          value={snippetInput}
                          onChange={(e) =>
                            handleParseConfigSnippet(e.target.value)
                          }
                          placeholder={
                            'const firebaseConfig = {\n  apiKey: "...",\n  authDomain: "...",\n  projectId: "...",\n  appId: "..."\n};'
                          }
                          className="w-full rounded-xl bg-[#0E1117] border border-white/[0.08] p-3 text-xs font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor="fb-conn-label"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Connection Label
                          </label>
                          <input
                            id="fb-conn-label"
                            type="text"
                            value={newConnLabel}
                            onChange={(e) => setNewConnLabel(e.target.value)}
                            placeholder="Backup Firebase 2"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-project"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Project ID *
                          </label>
                          <input
                            id="fb-conn-project"
                            type="text"
                            value={newConnProjectId}
                            onChange={(e) => {
                              const val = e.target.value;
                              setNewConnProjectId(val);
                              if (!newConnAuthDomain && val.trim()) {
                                setNewConnAuthDomain(
                                  `${val.trim()}.firebaseapp.com`,
                                );
                              }
                            }}
                            placeholder="my-project-id"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-db"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Firestore Database ID *
                          </label>
                          <input
                            id="fb-conn-db"
                            type="text"
                            value={newConnDatabaseId}
                            onChange={(e) =>
                              setNewConnDatabaseId(e.target.value)
                            }
                            placeholder="(default)"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-apikey"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            API Key *
                          </label>
                          <input
                            id="fb-conn-apikey"
                            type="text"
                            value={newConnApiKey}
                            onChange={(e) => setNewConnApiKey(e.target.value)}
                            placeholder="AIzaSy..."
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-authdomain"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Auth Domain *
                          </label>
                          <input
                            id="fb-conn-authdomain"
                            type="text"
                            value={newConnAuthDomain}
                            onChange={(e) =>
                              setNewConnAuthDomain(e.target.value)
                            }
                            placeholder="my-project-id.firebaseapp.com"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-appid"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            App ID *
                          </label>
                          <input
                            id="fb-conn-appid"
                            type="text"
                            value={newConnAppId}
                            onChange={(e) => setNewConnAppId(e.target.value)}
                            placeholder="1:123456:web:abcdef"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-bucket"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Storage Bucket
                          </label>
                          <input
                            id="fb-conn-bucket"
                            type="text"
                            value={newConnStorageBucket}
                            onChange={(e) =>
                              setNewConnStorageBucket(e.target.value)
                            }
                            placeholder="my-project-id.firebasestorage.app"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="fb-conn-sender"
                            className="block text-xs font-medium text-[#9CA3AF] mb-1.5"
                          >
                            Messaging Sender ID
                          </label>
                          <input
                            id="fb-conn-sender"
                            type="text"
                            value={newConnSenderId}
                            onChange={(e) => setNewConnSenderId(e.target.value)}
                            placeholder="764306020253"
                            className="w-full min-h-[42px] rounded-xl bg-[#0E1117] border border-white/[0.08] px-3 text-xs sm:text-sm font-mono text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                          />
                        </div>
                      </div>

                      {newConnDraftTest && (
                        <div
                          className={`rounded-xl border px-3 py-2 text-xs ${
                            newConnDraftTest.status === 'healthy'
                              ? 'bg-emerald-500/12 border-emerald-500/25 text-emerald-200'
                              : newConnDraftTest.status === 'permission_denied'
                                ? 'bg-amber-500/12 border-amber-500/25 text-amber-200'
                                : 'bg-rose-500/12 border-rose-500/25 text-rose-200'
                          }`}
                        >
                          {newConnDraftTest.message} (
                          {newConnDraftTest.latencyMs}ms)
                        </div>
                      )}

                      {fbActionError && (
                        <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
                          {fbActionError}
                        </div>
                      )}
                      {fbActionSuccess && (
                        <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/25 px-3 py-2 text-xs text-emerald-200">
                          {fbActionSuccess}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          disabled={isTestingDraft || isSavingNewConn}
                          onClick={() => void handleTestDraftConnection()}
                          className="min-h-[42px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-50 text-xs font-medium text-[#F3F5F8] transition-colors whitespace-nowrap"
                        >
                          {isTestingDraft ? 'Testing...' : 'Test Connection'}
                        </button>
                        <button
                          type="button"
                          disabled={isSavingNewConn}
                          onClick={() => void handleSaveNewConnection(false)}
                          className="min-h-[42px] px-4 rounded-xl bg-white/[0.1] hover:bg-white/[0.16] disabled:opacity-50 text-xs font-semibold text-[#F3F5F8] transition-colors whitespace-nowrap"
                        >
                          Save Standby
                        </button>
                        <button
                          type="button"
                          disabled={isSavingNewConn}
                          onClick={() => void handleSaveNewConnection(true)}
                          className="min-h-[42px] px-4 rounded-xl bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-50 text-xs font-semibold text-white flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <Check className="w-4 h-4" />
                          <span>
                            {isSavingNewConn
                              ? 'Saving...'
                              : 'Save & Switch Now'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </section>

                  {/* Setup Checklist for Any New Manual Firebase Project */}
                  <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-4 space-y-3">
                    <h2 className="text-sm font-semibold text-[#F3F5F8]">
                      Checklist for Any New Firebase Project
                    </h2>
                    <ol className="space-y-2 text-xs text-[#9CA3AF] list-decimal list-inside leading-relaxed">
                      <li>
                        Create a Firestore Database (Standard or Enterprise)
                        with ID{' '}
                        <code className="text-[#E5E7EB]">(default)</code> and
                        publish <code className="text-[#E5E7EB]">firestore.rules</code>{' '}
                        under Firestore Database → Rules.
                      </li>
                      <li>
                        Enable <strong className="text-[#E5E7EB]">Google</strong>{' '}
                        sign-in under Authentication → Sign-in method.
                      </li>
                      <li>
                        Add this app&apos;s domain under Authentication →
                        Settings → Authorized domains:{' '}
                        <code className="text-[#E5E7EB] break-all">
                          {typeof window !== 'undefined'
                            ? window.location.hostname
                            : ''}
                        </code>
                      </li>
                    </ol>

                    <div className="flex flex-wrap items-center gap-2 pt-1">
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

                      <button
                        type="button"
                        onClick={() => void handleCopyFirestoreRules()}
                        className="min-h-[38px] px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-medium text-[#E5E7EB] flex items-center gap-1.5 transition-colors"
                      >
                        <Copy className="w-3.5 h-3.5 text-emerald-400" />
                        <span>
                          {copiedHelperKey === 'rules'
                            ? 'firestore.rules Copied!'
                            : 'Copy firestore.rules'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowRulesPreview((prev) => !prev)}
                        className="min-h-[38px] px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-medium text-[#E5E7EB] transition-colors"
                      >
                        {showRulesPreview ? 'Hide Rules' : 'View Rules'}
                      </button>
                    </div>

                    {showRulesPreview && (
                      <textarea
                        readOnly
                        rows={7}
                        value={getBundledFirestoreRulesText()}
                        onFocus={(e) => e.currentTarget.select()}
                        className="w-full rounded-xl bg-[#0B0D11] border border-white/10 p-2.5 text-[11px] font-mono text-[#E5E7EB]"
                      />
                    )}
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
