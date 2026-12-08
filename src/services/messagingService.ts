import {getAdminIdToken} from '../config/firebase';
import type {
  AdminApiKeysState,
  AdminFcmStatus,
  AdminSessionVerification,
  AndroidApkConfig,
  BrandProfile,
  CallLogOutcome,
  CallLogType,
  ChatAttachment,
  ChatMessage,
  CodeApplicationStatus,
  ConversationSummary,
  CreatedAdminApiKey,
  CustomCustomerCall,
  HostingStorageStats,
  KeywordRepliesConfig,
  KeywordReplyRule,
  MessageStatus,
  MessagingService,
  PwaInstallPlatform,
  PwaInstallRecord,
  PwaInstallSource,
  SendMessagePayload,
  SequenceKey,
  ServerCleanupReport,
  UnsubscribeFn,
  VideoGalleryItem,
  WelcomeCallConfig,
  WelcomeConfig,
  WelcomeMessageItem,
} from '../types/chat';
import {matchKeywordReplyRule} from '../utils/keywordMatcher';
import {
  clearCustomerLocalHistory,
  enqueueOutboxMessage,
  getOrCreateBrowserSessionId,
  getOrCreatePwaInstallId,
  loadArchivedMessages,
  loadCachedMessages,
  loadOutboxQueue,
  outboxItemsToChatMessages,
  recoverIndexedDbSessionId,
  removeOutboxMessage,
  saveCachedMessages,
  type QueuedOutgoingMessage,
} from './browserChatStore';
import {
  compressAppIconPngForFirestore,
  compressImageForFirestore,
  compressLogoForFirestore,
  deleteVideoFromFirestore,
  mediaExistsOnHosting,
  prefetchVideoForInstantPlayback,
  resolveFirestoreAudioUrl,
  resolveVideoUrlFast,
  uploadAudioToFirestore,
  uploadVideoToFirestore,
} from './firebaseMedia';
import {getAudioBlob, getMediaBlob} from './mediaStorage';

const BRAND_CACHE_KEY = 'chat_brand_profile_v1';
const APK_CACHE_KEY = 'chat_android_apk_info_v1';
const WELCOME_CALL_CACHE_KEY = 'chat_welcome_call_config_v1';
const WELCOME_CALL_USED_PREFIX = 'chat_welcome_call_used_v1_';
const PENDING_REPLIES_PREFIX = 'chat_pending_replies_v1_';
const PENDING_STAGE_PREFIX = 'chat_pending_stage_v1_';
const PENDING_EVALS_PREFIX = 'chat_pending_evals_v1_';
const PWA_INSTALL_SYNCED_PREFIX = 'chat_pwa_install_synced_v1_';
const SEQUENCE_CACHE_PREFIX = 'chat_seq_cfg_hosting_v1_';
const KEYWORD_REPLIES_CACHE_KEY = 'chat_keyword_replies_hosting_v1';
const VIDEO_GALLERY_CACHE_KEY = 'chat_video_gallery_hosting_v1';

const SEQUENCE_CACHE_TTL_MS = 5 * 60 * 1000;
const KEYWORD_REPLIES_CACHE_TTL_MS = 15 * 1000;
const VIDEO_GALLERY_CACHE_TTL_MS = 5 * 60 * 1000;
const LIVE_SETTINGS_SYNC_INTERVAL_MS = 8_000;

const STAGE_COMPLETED_FIELD_MAP: Partial<Record<SequenceKey, string>> = {
  welcome: 'welcomeSent',
  secondReply: 'secondReplySent',
  thirdReply: 'thirdReplySent',
  fourthReply: 'fourthReplySent',
  codePrompt: 'codePromptSent',
  postCodeReply: 'postCodeReplySent',
};

type AutoReplyDispatchKey = SequenceKey | 'keywordReply';

interface PendingReplyItem {
  id: string;
  msgId: string;
  key: AutoReplyDispatchKey;
  item: WelcomeMessageItem;
  messageKind?: 'standard' | 'codePrompt';
}

interface PendingCustomerEvaluation {
  id: string;
  text: string;
}

class HttpStatusError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

function loadPendingReplies(sessionId: string): PendingReplyItem[] {
  try {
    const raw = window.localStorage.getItem(
      `${PENDING_REPLIES_PREFIX}${sessionId}`,
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PendingReplyItem[]) : [];
  } catch {
    return [];
  }
}

function savePendingReplies(
  sessionId: string,
  items: PendingReplyItem[],
): void {
  try {
    const key = `${PENDING_REPLIES_PREFIX}${sessionId}`;
    if (items.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(items));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function loadPendingStage(sessionId: string): SequenceKey | null {
  try {
    const raw = window.localStorage.getItem(
      `${PENDING_STAGE_PREFIX}${sessionId}`,
    );
    if (
      raw === 'welcome' ||
      raw === 'secondReply' ||
      raw === 'thirdReply' ||
      raw === 'fourthReply' ||
      raw === 'afterCall' ||
      raw === 'repeatCall' ||
      raw === 'codePrompt' ||
      raw === 'postCodeReply'
    ) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

function savePendingStage(
  sessionId: string,
  stage: SequenceKey | null,
): void {
  try {
    const key = `${PENDING_STAGE_PREFIX}${sessionId}`;
    if (!stage) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, stage);
    }
  } catch {
    // Ignore storage quota errors
  }
}

function loadPendingEvaluations(sessionId: string): PendingCustomerEvaluation[] {
  try {
    const raw = window.localStorage.getItem(
      `${PENDING_EVALS_PREFIX}${sessionId}`,
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is PendingCustomerEvaluation =>
        Boolean(x) &&
        typeof x === 'object' &&
        typeof (x as PendingCustomerEvaluation).id === 'string' &&
        typeof (x as PendingCustomerEvaluation).text === 'string',
    );
  } catch {
    return [];
  }
}

function savePendingEvaluations(
  sessionId: string,
  items: PendingCustomerEvaluation[],
): void {
  try {
    const key = `${PENDING_EVALS_PREFIX}${sessionId}`;
    if (items.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(items.slice(-20)));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function removePendingEvaluationById(sessionId: string, evalId: string): void {
  if (!evalId) return;
  const remaining = loadPendingEvaluations(sessionId).filter(
    (x) => x.id !== evalId,
  );
  savePendingEvaluations(sessionId, remaining);
}

function createSafeId(prefix = ''): string {
  const raw =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return prefix ? `${prefix}_${cleaned}` : cleaned;
}

function isNetworkUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    error instanceof TypeError ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('failed to fetch') ||
    msg.includes('load failed')
  );
}

function isPermanentClientError(error: unknown): boolean {
  if (error instanceof HttpStatusError) {
    return (
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429
    );
  }
  return false;
}

export function formatCallDurationSummary(
  callType: CallLogType,
  durationSec: number,
  outcome: CallLogOutcome,
): string {
  const label = callType === 'video' ? 'Video call' : 'Voice call';
  if (outcome === 'missed') {
    return `Missed ${callType === 'video' ? 'video' : 'voice'} call`;
  }
  if (outcome === 'cancelled' || durationSec <= 0) {
    return `${label} · Cancelled`;
  }
  const safe = Math.max(1, Math.round(durationSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins > 0 && secs > 0) {
    return `${label} · ${mins} min ${secs} sec`;
  }
  if (mins > 0) {
    return `${label} · ${mins} min`;
  }
  return `${label} · ${secs} sec`;
}

function normalizeServerConversation(
  sessionId: string,
  raw: Record<string, unknown>,
  serverNow?: number,
): ConversationSummary {
  const codeStatus: CodeApplicationStatus =
    raw.codeStatus === 'pending' ||
    raw.codeStatus === 'approved' ||
    raw.codeStatus === 'rejected'
      ? raw.codeStatus
      : 'none';

  const blocked = Boolean(raw.blocked);
  const rawActiveCallType: CallLogType | undefined =
    !blocked && (raw.activeCallType === 'video' || raw.activeCallType === 'audio')
      ? raw.activeCallType
      : undefined;
  const rawActiveCallPhase: ConversationSummary['activeCallPhase'] =
    rawActiveCallType &&
    (raw.activeCallPhase === 'ringing' ||
      raw.activeCallPhase === 'connecting' ||
      raw.activeCallPhase === 'connected')
      ? raw.activeCallPhase
      : rawActiveCallType
        ? 'ringing'
        : undefined;

  const localRefNow = Date.now();
  const rawStartedAt =
    rawActiveCallType && typeof raw.activeCallStartedAt === 'number'
      ? raw.activeCallStartedAt
      : undefined;
  const rawUpdatedAt =
    rawActiveCallType && typeof raw.activeCallUpdatedAt === 'number'
      ? raw.activeCallUpdatedAt
      : undefined;

  const activeCallStartedAt =
    rawStartedAt !== undefined
      ? typeof serverNow === 'number'
        ? localRefNow - Math.max(0, serverNow - rawStartedAt)
        : rawStartedAt
      : undefined;
  const activeCallUpdatedAt =
    rawUpdatedAt !== undefined
      ? typeof serverNow === 'number'
        ? localRefNow - Math.max(0, serverNow - rawUpdatedAt)
        : rawUpdatedAt
      : undefined;

  return {
    sessionId:
      typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : sessionId,
    customerLabel:
      typeof raw.customerLabel === 'string' && raw.customerLabel
        ? raw.customerLabel
        : `Customer ${sessionId.slice(-4).toUpperCase()}`,
    lastMessageText:
      typeof raw.lastMessageText === 'string' ? raw.lastMessageText : '',
    lastSender:
      raw.lastSender === 'remote' || raw.lastSender === 'welcome'
        ? raw.lastSender
        : 'customer',
    messageCount:
      typeof raw.messageCount === 'number' ? raw.messageCount : 0,
    unreadByAdmin:
      typeof raw.unreadByAdmin === 'number' ? raw.unreadByAdmin : 0,
    blocked,
    blockedAt:
      typeof raw.blockedAt === 'number' ? raw.blockedAt : undefined,
    activeCallType: rawActiveCallType,
    activeCallPhase: rawActiveCallPhase,
    activeCallStartedAt,
    activeCallUpdatedAt,
    welcomeSent: Boolean(raw.welcomeSent),
    secondReplySent: Boolean(raw.secondReplySent),
    thirdReplySent: Boolean(raw.thirdReplySent),
    fourthReplySent: Boolean(raw.fourthReplySent),
    welcomeCallUsed: Boolean(raw.welcomeCallUsed),
    codePromptSent: Boolean(raw.codePromptSent),
    postCodeReplySent: Boolean(raw.postCodeReplySent),
    submittedCode:
      typeof raw.submittedCode === 'string' ? raw.submittedCode : '',
    codeStatus,
    codeSubmittedAt:
      typeof raw.codeSubmittedAt === 'number' ? raw.codeSubmittedAt : undefined,
    customCallVideoId:
      typeof raw.customCallVideoId === 'string' ? raw.customCallVideoId : '',
    customCallVideoFileName:
      typeof raw.customCallVideoFileName === 'string'
        ? raw.customCallVideoFileName
        : '',
    customCallVideoMimeType:
      typeof raw.customCallVideoMimeType === 'string' &&
      raw.customCallVideoMimeType
        ? raw.customCallVideoMimeType
        : 'video/mp4',
    customCallDurationMin:
      typeof raw.customCallDurationMin === 'number'
        ? raw.customCallDurationMin
        : 0,
    customCallUsed: Boolean(raw.customCallUsed),
    customCallApprovedAt:
      typeof raw.customCallApprovedAt === 'number'
        ? raw.customCallApprovedAt
        : undefined,
    lastCallType:
      raw.lastCallType === 'video' || raw.lastCallType === 'audio'
        ? raw.lastCallType
        : undefined,
    lastCallDurationSec:
      typeof raw.lastCallDurationSec === 'number'
        ? raw.lastCallDurationSec
        : undefined,
    lastCallOutcome:
      raw.lastCallOutcome === 'completed' ||
      raw.lastCallOutcome === 'missed' ||
      raw.lastCallOutcome === 'cancelled'
        ? raw.lastCallOutcome
        : undefined,
    lastCallAt: typeof raw.lastCallAt === 'number' ? raw.lastCallAt : undefined,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

async function normalizeServerMessages(
  rawList: Array<Record<string, unknown>>,
): Promise<ChatMessage[]> {
  return Promise.all(
    rawList.map(async (raw) => {
      const id =
        typeof raw.id === 'string' && raw.id ? raw.id : createSafeId('msg');
      const sender = raw.sender === 'customer' ? 'customer' : ('remote' as const);
      const status: MessageStatus =
        raw.status === 'delivered' || raw.status === 'seen'
          ? raw.status
          : 'sent';

      let audio: ChatMessage['audio'] | undefined;
      if (raw.audio && typeof raw.audio === 'object') {
        const a = raw.audio as Record<string, unknown>;
        const storageId =
          typeof a.storageId === 'string' ? a.storageId.trim() : '';
        const mimeType =
          typeof a.mimeType === 'string' && a.mimeType
            ? a.mimeType
            : 'audio/mpeg';
        const durationSec =
          typeof a.durationSec === 'number' ? a.durationSec : 1;
        let resolvedUrl =
          typeof a.url === 'string' && a.url
            ? a.url
            : storageId
              ? `/api/media/${encodeURIComponent(storageId)}`
              : '';
        if (storageId) {
          const cachedOrServer = await resolveFirestoreAudioUrl(
            storageId,
            mimeType,
          ).catch(() => null);
          if (cachedOrServer) {
            resolvedUrl = cachedOrServer;
          }
        }
        audio = {
          url: resolvedUrl,
          mimeType,
          durationSec,
          storageId: storageId || undefined,
        };
      }

      let attachments: ChatAttachment[] | undefined;
      if (Array.isArray(raw.attachments) && raw.attachments.length > 0) {
        const first = raw.attachments[0] as Record<string, unknown>;
        if (first && typeof first === 'object') {
          attachments = [
            {
              id:
                typeof first.id === 'string' && first.id
                  ? first.id
                  : `${id}_att`,
              kind: first.kind === 'image' ? 'image' : 'file',
              name:
                typeof first.name === 'string' && first.name
                  ? first.name
                  : 'Attachment',
              mimeType:
                typeof first.mimeType === 'string' && first.mimeType
                  ? first.mimeType
                  : 'application/octet-stream',
              size: typeof first.size === 'number' ? first.size : 0,
              url: typeof first.url === 'string' ? first.url : '',
            },
          ];
        }
      }

      const messageKind =
        raw.messageKind === 'codePrompt'
          ? 'codePrompt'
          : raw.messageKind === 'callLog'
            ? 'callLog'
            : 'standard';

      const callType: CallLogType | undefined =
        raw.callType === 'video' || raw.callType === 'audio'
          ? raw.callType
          : undefined;
      const callOutcome: CallLogOutcome | undefined =
        raw.callOutcome === 'completed' ||
        raw.callOutcome === 'missed' ||
        raw.callOutcome === 'cancelled'
          ? raw.callOutcome
          : undefined;
      const callDurationSec =
        typeof raw.callDurationSec === 'number'
          ? raw.callDurationSec
          : undefined;

      return {
        id,
        text: typeof raw.text === 'string' ? raw.text : '',
        sender,
        timestamp:
          typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
        status,
        audio,
        attachments,
        messageKind,
        callType,
        callDurationSec,
        callOutcome,
      };
    }),
  );
}

class HostingMessagingService implements MessagingService {
  private sessionId = getOrCreateBrowserSessionId();
  private sequenceTimers: number[] = [];
  private sequenceEpoch = 0;
  private sequenceQueue: Promise<void> = Promise.resolve();
  private activeSequenceCount = 0;
  private isRemoteTyping = false;
  private typingListeners = new Set<(isTyping: boolean) => void>();
  private syncedMessages: ChatMessage[] = [];
  private customerListeners = new Set<(messages: ChatMessage[]) => void>();
  private customerConvListeners = new Set<
    (conversation: ConversationSummary | null) => void
  >();
  private brandListeners = new Set<(profile: BrandProfile) => void>();
  private apkListeners = new Set<(info: AndroidApkConfig) => void>();
  private welcomeCallListeners = new Set<(config: WelcomeCallConfig) => void>();
  private lastBrandSignature = '';
  private lastWelcomeCallSignature = '';
  private lastApkSignature = '';
  private settingsSyncTimer: number | null = null;
  private settingsSyncListenersAttached = false;
  private brandRefreshInFlight: Promise<void> | null = null;
  private welcomeCallRefreshInFlight: Promise<void> | null = null;
  private apkRefreshInFlight: Promise<void> | null = null;
  private sequenceMemoryCache = new Map<
    string,
    {config: WelcomeConfig; cachedAt: number}
  >();
  private keywordRepliesMemoryCache: {
    config: KeywordRepliesConfig;
    cachedAt: number;
  } | null = null;
  private videoGalleryMemoryCache: {
    items: VideoGalleryItem[];
    cachedAt: number;
  } | null = null;
  private latestConvSummary: ConversationSummary | null = null;
  private hasServerConvSnapshot = false;
  private convMutationEpoch = 0;
  private isFlushingOutbox = false;
  private isResumingPending = false;
  private resumeRetryTimer: number | null = null;
  private commitQueue: Promise<void> = Promise.resolve();
  private activeSequenceReservations = new Set<string>();
  private customerPollTimer: number | null = null;
  private customerPollInFlight = false;
  private adminInboxRefreshCallbacks = new Set<() => Promise<void>>();
  private adminThreadRefreshCallbacks = new Map<string, Set<() => Promise<void>>>();

  private async fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, {
      cache: 'no-store',
      ...init,
    });
    if (!res.ok) {
      let msg = `Request failed (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as {error?: string};
        if (errBody?.error) msg = errBody.error;
      } catch {
        // Use HTTP fallback message
      }
      throw new HttpStatusError(msg, res.status);
    }
    return (await res.json()) as T;
  }

  private async adminFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const token = await getAdminIdToken();
    if (!token) {
      throw new Error(
        'Please sign in with your authorized admin Google account.',
      );
    }
    const headers = new Headers(init?.headers ?? {});
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('X-Admin-Token', token);
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return this.fetchJson<T>(url, {
      ...init,
      headers,
    });
  }

  private runSerializedCommit<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.commitQueue.then(fn, fn);
    this.commitQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private setRemoteTyping(next: boolean): void {
    if (this.isRemoteTyping === next) return;
    this.isRemoteTyping = next;
    this.typingListeners.forEach((cb) => cb(next));
  }

  subscribeTyping(listener: (isTyping: boolean) => void): UnsubscribeFn {
    this.typingListeners.add(listener);
    listener(this.isRemoteTyping);
    return () => {
      this.typingListeners.delete(listener);
    };
  }

  private waitWithEpoch(delayMs: number, epoch: number): Promise<boolean> {
    if (this.sequenceEpoch !== epoch) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timerId = window.setTimeout(() => {
        this.sequenceTimers = this.sequenceTimers.filter((id) => id !== timerId);
        resolve(this.sequenceEpoch === epoch);
      }, delayMs);
      this.sequenceTimers.push(timerId);
    });
  }

  getCustomerSessionId(): string {
    return this.sessionId;
  }

  private emitCustomerConversation(): void {
    this.customerConvListeners.forEach((cb) => cb(this.latestConvSummary));
  }

  private async emitCustomerMessages(): Promise<void> {
    if (this.customerListeners.size === 0) return;
    const [archived, queue] = await Promise.all([
      loadArchivedMessages(this.sessionId),
      loadOutboxQueue(this.sessionId),
    ]);
    const queuedMsgs = await outboxItemsToChatMessages(queue);
    const byId = new Map<string, ChatMessage>();
    for (const msg of archived) {
      byId.set(msg.id, msg);
    }
    for (const msg of this.syncedMessages) {
      byId.set(msg.id, msg);
    }
    for (const msg of queuedMsgs) {
      byId.set(msg.id, msg);
    }
    const combined = Array.from(byId.values()).sort(
      (a, b) => a.timestamp - b.timestamp,
    );
    this.customerListeners.forEach((cb) => cb(combined));
  }

  private async pullCustomerSessionFromHosting(): Promise<void> {
    if (this.customerPollInFlight) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.customerPollInFlight = true;
    const startEpoch = this.convMutationEpoch;
    let shouldRepullAfterFinish = false;
    try {
      const data = await this.fetchJson<{
        conversation: Record<string, unknown> | null;
        messages: Array<Record<string, unknown>>;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}`);

      if (this.convMutationEpoch !== startEpoch) {
        shouldRepullAfterFinish = true;
        return;
      }

      this.hasServerConvSnapshot = true;
      const normalizedConv = data.conversation
        ? normalizeServerConversation(this.sessionId, data.conversation)
        : null;
      this.latestConvSummary = normalizedConv;
      this.emitCustomerConversation();

      if (
        normalizedConv?.codeStatus === 'approved' &&
        normalizedConv.customCallVideoId &&
        !normalizedConv.customCallUsed
      ) {
        void prefetchVideoForInstantPlayback(normalizedConv.customCallVideoId);
      }

      const mapped = await normalizeServerMessages(
        Array.isArray(data.messages) ? data.messages : [],
      );
      if (this.convMutationEpoch !== startEpoch) {
        shouldRepullAfterFinish = true;
        return;
      }

      if (mapped.length > 0 || normalizedConv === null) {
        this.syncedMessages = mapped;
        await saveCachedMessages(this.sessionId, mapped);
      }
      await this.emitCustomerMessages();
    } catch {
      // Keep current cached messages when temporarily offline
    } finally {
      this.customerPollInFlight = false;
      if (
        shouldRepullAfterFinish &&
        (this.customerListeners.size > 0 || this.customerConvListeners.size > 0)
      ) {
        void this.pullCustomerSessionFromHosting();
      }
    }
  }

  private startCustomerPollingIfNeeded(): void {
    if (
      this.customerPollTimer !== null ||
      (this.customerListeners.size === 0 &&
        this.customerConvListeners.size === 0)
    ) {
      return;
    }
    this.customerPollTimer = window.setInterval(() => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        void this.pullCustomerSessionFromHosting();
      }
    }, 2500);
  }

  private stopCustomerPollingIfIdle(): void {
    if (
      this.customerListeners.size === 0 &&
      this.customerConvListeners.size === 0 &&
      this.customerPollTimer !== null
    ) {
      window.clearInterval(this.customerPollTimer);
      this.customerPollTimer = null;
    }
  }

  async getMessages(): Promise<ChatMessage[]> {
    try {
      await this.pullCustomerSessionFromHosting();
    } catch {
      // Fallback to cache below
    }
    const [archived, cached, queue] = await Promise.all([
      loadArchivedMessages(this.sessionId),
      loadCachedMessages(this.sessionId),
      loadOutboxQueue(this.sessionId),
    ]);
    const queuedMsgs = await outboxItemsToChatMessages(queue);
    const byId = new Map<string, ChatMessage>();
    for (const msg of archived) byId.set(msg.id, msg);
    for (const msg of (this.syncedMessages.length > 0
      ? this.syncedMessages
      : cached)) {
      byId.set(msg.id, msg);
    }
    for (const msg of queuedMsgs) byId.set(msg.id, msg);
    return Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  subscribe(listener: (messages: ChatMessage[]) => void): UnsubscribeFn {
    this.customerListeners.add(listener);
    let active = true;

    const handleOnline = () => {
      void this.flushOutbox();
      void this.resumePendingReplies();
      void this.pullCustomerSessionFromHosting();
    };
    const handleFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void this.flushOutbox();
        void this.resumePendingReplies();
        void this.pullCustomerSessionFromHosting();
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);

    void (async () => {
      const cachedInitial = await loadCachedMessages(this.sessionId);
      if (cachedInitial.length === 0) {
        const recovered = await recoverIndexedDbSessionId();
        if (recovered && recovered !== this.sessionId) {
          this.sessionId = recovered;
        }
      }
      if (!active) return;

      const hydrated = await loadCachedMessages(this.sessionId);
      if (!active) return;
      if (hydrated.length > 0 || this.syncedMessages.length === 0) {
        this.syncedMessages = hydrated;
      }
      await this.emitCustomerMessages();
      await this.pullCustomerSessionFromHosting();
      if (!active) return;
      this.startCustomerPollingIfNeeded();

      if (typeof navigator === 'undefined' || navigator.onLine) {
        void this.flushOutbox();
        void this.resumePendingReplies();
      }
    })();

    return () => {
      active = false;
      this.customerListeners.delete(listener);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
      this.stopCustomerPollingIfIdle();
    };
  }

  subscribeCustomerConversation(
    listener: (conversation: ConversationSummary | null) => void,
  ): UnsubscribeFn {
    this.customerConvListeners.add(listener);
    let active = true;

    void (async () => {
      const cachedInitial = await loadCachedMessages(this.sessionId);
      if (cachedInitial.length === 0) {
        const recovered = await recoverIndexedDbSessionId();
        if (recovered && recovered !== this.sessionId) {
          this.sessionId = recovered;
        }
      }
      if (!active) return;
      if (this.hasServerConvSnapshot) {
        listener(this.latestConvSummary);
      } else {
        await this.pullCustomerSessionFromHosting();
      }
      if (active) {
        this.startCustomerPollingIfNeeded();
      }
    })();

    return () => {
      active = false;
      this.customerConvListeners.delete(listener);
      this.stopCustomerPollingIfIdle();
    };
  }

  private async notifyAdminInbox(): Promise<void> {
    await Promise.all(
      Array.from(this.adminInboxRefreshCallbacks).map((fn) =>
        fn().catch(() => {}),
      ),
    );
  }

  private async notifyAdminThread(sessionId: string): Promise<void> {
    const callbacks = this.adminThreadRefreshCallbacks.get(sessionId);
    if (callbacks) {
      await Promise.all(
        Array.from(callbacks).map((fn) => fn().catch(() => {})),
      );
    }
    await this.notifyAdminInbox();
  }

  subscribeConversations(
    listener: (conversations: ConversationSummary[]) => void,
    onError?: (error: Error) => void,
  ): UnsubscribeFn {
    let active = true;
    let inFlight = false;

    const fetchAndEmit = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const data = await this.adminFetchJson<{
          conversations?: Array<Record<string, unknown>>;
          serverNow?: number;
        }>('/api/admin/conversations');
        if (!active) return;
        const serverNow =
          typeof data.serverNow === 'number' ? data.serverNow : undefined;
        const list = Array.isArray(data.conversations)
          ? data.conversations.map((item) =>
              normalizeServerConversation(
                typeof item.sessionId === 'string' ? item.sessionId : '',
                item,
                serverNow,
              ),
            )
          : [];
        listener(list);
      } catch (err) {
        if (!active) return;
        if (onError) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        inFlight = false;
      }
    };

    this.adminInboxRefreshCallbacks.add(fetchAndEmit);
    void fetchAndEmit();

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchAndEmit();
      }
    }, 2000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void fetchAndEmit();
      }
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      this.adminInboxRefreshCallbacks.delete(fetchAndEmit);
    };
  }

  subscribeConversationMessages(
    sessionId: string,
    listener: (messages: ChatMessage[]) => void,
  ): UnsubscribeFn {
    let active = true;
    let inFlight = false;

    const fetchAndEmit = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const data = await this.adminFetchJson<{
          messages?: Array<Record<string, unknown>>;
        }>(`/api/admin/conversations/${encodeURIComponent(sessionId)}`);
        if (!active) return;
        const mapped = await normalizeServerMessages(
          Array.isArray(data.messages) ? data.messages : [],
        );
        listener(mapped);
      } catch {
        // Keep current thread UI on transient error
      } finally {
        inFlight = false;
      }
    };

    let setForSession = this.adminThreadRefreshCallbacks.get(sessionId);
    if (!setForSession) {
      setForSession = new Set();
      this.adminThreadRefreshCallbacks.set(sessionId, setForSession);
    }
    setForSession.add(fetchAndEmit);
    void fetchAndEmit();

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchAndEmit();
      }
    }, 2000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void fetchAndEmit();
      }
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      const currentSet = this.adminThreadRefreshCallbacks.get(sessionId);
      if (currentSet) {
        currentSet.delete(fetchAndEmit);
        if (currentSet.size === 0) {
          this.adminThreadRefreshCallbacks.delete(sessionId);
        }
      }
    };
  }

  private async queueMessageOffline(
    normalized: SendMessagePayload,
  ): Promise<ChatMessage> {
    const localId = createSafeId('queued');
    const createdAt = Date.now();
    let preparedAttachments = normalized.attachments;
    if (preparedAttachments?.length && preparedAttachments[0].kind === 'image') {
      const first = preparedAttachments[0];
      const compressed = await compressImageForFirestore(first.url);
      preparedAttachments = [{...first, url: compressed}];
    }

    const item: QueuedOutgoingMessage = {
      localId,
      createdAt,
      payload: {
        ...normalized,
        attachments: preparedAttachments,
      },
    };
    await enqueueOutboxMessage(this.sessionId, item);
    await this.emitCustomerMessages();

    return {
      id: localId,
      text: (normalized.text ?? '').trim().slice(0, 4000),
      sender: 'customer',
      timestamp: createdAt,
      status: 'queued',
      attachments: preparedAttachments,
      audio: normalized.audio,
    };
  }

  private async flushOutbox(): Promise<void> {
    if (this.isFlushingOutbox) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    this.isFlushingOutbox = true;
    try {
      const queue = await loadOutboxQueue(this.sessionId);
      for (const item of queue) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
        try {
          await this.commitPayloadToHosting(item.payload);
          await removeOutboxMessage(this.sessionId, item.localId);
          await this.emitCustomerMessages();
        } catch (err) {
          if (!isPermanentClientError(err)) {
            break;
          }
          await removeOutboxMessage(this.sessionId, item.localId);
        }
      }
    } finally {
      this.isFlushingOutbox = false;
    }
  }

  async sendMessage(payload: string | SendMessagePayload): Promise<ChatMessage> {
    const normalized: SendMessagePayload =
      typeof payload === 'string' ? {text: payload} : payload;

    const trimmed = (normalized.text ?? '').trim().slice(0, 4000);
    const attachments = normalized.attachments?.length
      ? normalized.attachments
      : undefined;
    const audio = normalized.audio;

    if (!trimmed && !attachments && !audio) {
      throw new Error('Cannot send an empty message.');
    }

    if (this.latestConvSummary?.blocked) {
      throw new HttpStatusError(
        'You have been blocked from sending messages.',
        403,
      );
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return this.queueMessageOffline({text: trimmed, attachments, audio});
    }

    try {
      return await this.commitPayloadToHosting({
        text: trimmed,
        attachments,
        audio,
      });
    } catch (error) {
      if (isNetworkUnavailableError(error)) {
        return this.queueMessageOffline({text: trimmed, attachments, audio});
      }
      throw error;
    }
  }

  private async commitPayloadToHosting(
    normalized: SendMessagePayload,
  ): Promise<ChatMessage> {
    const trimmed = (normalized.text ?? '').trim().slice(0, 4000);
    const attachments = normalized.attachments?.length
      ? normalized.attachments
      : undefined;
    const audio = normalized.audio;

    let uploadedAudioId: string | undefined;
    if (audio) {
      const storageId = audio.storageId || createSafeId('voice');
      const blob = await getAudioBlob(storageId);
      if (blob) {
        await uploadAudioToFirestore(storageId, blob, audio.mimeType);
      }
      uploadedAudioId = storageId;
    }

    let preparedAttachments: ChatAttachment[] | undefined;
    if (attachments && attachments.length > 0) {
      const firstAtt = attachments[0];
      if (firstAtt.kind === 'image' && firstAtt.url) {
        const compressedImage = await compressImageForFirestore(firstAtt.url);
        preparedAttachments = [{...firstAtt, url: compressedImage}];
      } else {
        preparedAttachments = [firstAtt];
      }
    }

    const msgId = createSafeId('msg');
    const now = Date.now();
    let createdMessage: ChatMessage = {
      id: msgId,
      text: trimmed,
      sender: 'customer',
      timestamp: now,
      status: 'sent',
      attachments: preparedAttachments,
      audio,
    };

    await this.runSerializedCommit(async () => {
      let localCallUsed = false;
      try {
        localCallUsed =
          window.localStorage.getItem(
            `${WELCOME_CALL_USED_PREFIX}${this.sessionId}`,
          ) === '1';
      } catch {
        localCallUsed = false;
      }
      const welcomeCallCompleted =
        Boolean(this.latestConvSummary?.welcomeCallUsed) || localCallUsed;

      const bodyPayload: Record<string, unknown> = {
        id: msgId,
        sender: 'customer',
        text: trimmed,
        timestamp: now,
      };
      if (uploadedAudioId && audio) {
        bodyPayload.audio = {
          storageId: uploadedAudioId,
          mimeType: audio.mimeType.slice(0, 100),
          durationSec: Math.max(
            0,
            Math.min(3600, Math.round(audio.durationSec)),
          ),
        };
      }
      if (preparedAttachments?.length) {
        bodyPayload.attachments = preparedAttachments;
      }
      if (welcomeCallCompleted) {
        bodyPayload.welcomeCallUsed = true;
      }

      this.convMutationEpoch += 1;
      let res: {
        ok: boolean;
        conversation: Record<string, unknown>;
        message: Record<string, unknown>;
      };
      try {
        res = await this.fetchJson<{
          ok: boolean;
          conversation: Record<string, unknown>;
          message: Record<string, unknown>;
        }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/messages`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(bodyPayload),
        });
      } catch (err) {
        this.convMutationEpoch += 1;
        if (err instanceof HttpStatusError && err.status === 403) {
          this.markLocalConversationBlocked();
        }
        throw err;
      }
      this.convMutationEpoch += 1;

      this.hasServerConvSnapshot = true;
      this.latestConvSummary = normalizeServerConversation(
        this.sessionId,
        res.conversation,
      );
      this.emitCustomerConversation();

      const [mappedMsg] = await normalizeServerMessages([res.message]);
      if (mappedMsg) {
        createdMessage = mappedMsg;
      }
      if (!this.syncedMessages.some((m) => m.id === createdMessage.id)) {
        this.syncedMessages = [...this.syncedMessages, createdMessage];
        await saveCachedMessages(this.sessionId, this.syncedMessages);
      }
      await this.emitCustomerMessages();

      void this.enqueueCustomerAutoReplyCheck(this.sessionId, trimmed);
    });

    // Customer message status lifecycle: ✓ -> ✓✓ -> ○
    window.setTimeout(() => {
      void this.updateCustomerMessageStatus(msgId, 'delivered');
    }, 550);

    window.setTimeout(() => {
      void this.updateCustomerMessageStatus(msgId, 'seen');
    }, 1450);

    return createdMessage;
  }

  private async updateCustomerMessageStatus(
    msgId: string,
    status: 'delivered' | 'seen',
  ): Promise<void> {
    try {
      await fetch(
        `/api/conversations/${encodeURIComponent(this.sessionId)}/messages/${encodeURIComponent(msgId)}/status`,
        {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({status}),
        },
      );
      this.syncedMessages = this.syncedMessages.map((m) =>
        m.id === msgId ? {...m, status} : m,
      );
      await saveCachedMessages(this.sessionId, this.syncedMessages);
      await this.emitCustomerMessages();
    } catch {
      // Non-fatal if offline
    }
  }

  private async ensureConversationOnServer(): Promise<void> {
    if (this.latestConvSummary) return;
    try {
      this.convMutationEpoch += 1;
      const res = await this.fetchJson<{
        conversation: Record<string, unknown>;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/stage`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({}),
      });
      this.convMutationEpoch += 1;
      this.hasServerConvSnapshot = true;
      this.latestConvSummary = normalizeServerConversation(
        this.sessionId,
        res.conversation,
      );
      this.emitCustomerConversation();
    } catch {
      // Ignore if offline
    }
  }

  private async markStageCompletedStrict(
    sessionId: string,
    key: SequenceKey,
  ): Promise<ConversationSummary | null> {
    const field = STAGE_COMPLETED_FIELD_MAP[key];
    if (!field) {
      return sessionId === this.sessionId ? this.latestConvSummary : null;
    }
    this.convMutationEpoch += 1;
    const res = await this.fetchJson<{
      conversation: Record<string, unknown>;
    }>(`/api/conversations/${encodeURIComponent(sessionId)}/stage`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({[field]: true}),
    });
    this.convMutationEpoch += 1;
    if (res.conversation) {
      const normalized = normalizeServerConversation(sessionId, res.conversation);
      if (sessionId === this.sessionId) {
        this.hasServerConvSnapshot = true;
        this.latestConvSummary = normalized;
        this.emitCustomerConversation();
      }
      return normalized;
    }
    return sessionId === this.sessionId ? this.latestConvSummary : null;
  }

  private async isWelcomeCallEnabledForSession(): Promise<boolean> {
    let resolvedCallCfg: {enabled?: boolean; videoId?: string} | null = null;
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        resolvedCallCfg = await this.fetchJson<{
          enabled?: boolean;
          videoId?: string;
        }>('/api/settings/welcome-call');
      } catch {
        resolvedCallCfg = null;
      }
    }
    if (!resolvedCallCfg) {
      try {
        const cachedCallRaw = window.localStorage.getItem(
          WELCOME_CALL_CACHE_KEY,
        );
        if (cachedCallRaw) {
          resolvedCallCfg = JSON.parse(cachedCallRaw) as {
            enabled?: boolean;
            videoId?: string;
          };
        }
      } catch {
        resolvedCallCfg = null;
      }
    }
    if (!resolvedCallCfg) return false;
    const hasVideo =
      typeof resolvedCallCfg.videoId === 'string' &&
      resolvedCallCfg.videoId.trim().length > 0;
    return Boolean(resolvedCallCfg.enabled) && hasVideo;
  }

  private async resolveNextAutoReplyStep(
    sessionId: string,
    conv: ConversationSummary,
  ): Promise<SequenceKey | 'keywordReply' | 'WAIT_FOR_WELCOME_CALL' | 'DONE'> {
    const wasWelcomeSent = Boolean(conv.welcomeSent);
    const wasSecondSent = Boolean(conv.secondReplySent);
    const wasThirdSent = Boolean(conv.thirdReplySent);
    const wasFourthSent = Boolean(conv.fourthReplySent);
    const wasCodePromptSent = Boolean(conv.codePromptSent);
    const wasPostCodeReplySent = Boolean(conv.postCodeReplySent);
    const wasCustomCallUsed = Boolean(conv.customCallUsed);
    const codeStatus = conv.codeStatus || 'none';

    let localCallUsed = false;
    try {
      localCallUsed =
        window.localStorage.getItem(`${WELCOME_CALL_USED_PREFIX}${sessionId}`) ===
        '1';
    } catch {
      localCallUsed = false;
    }
    const welcomeCallCompleted = Boolean(conv.welcomeCallUsed) || localCallUsed;

    let welcomeCallEnabled = false;
    if (wasFourthSent && !welcomeCallCompleted) {
      welcomeCallEnabled = await this.isWelcomeCallEnabledForSession();
    }
    const welcomeStageDone =
      wasFourthSent && (welcomeCallCompleted || !welcomeCallEnabled);

    if (!wasWelcomeSent) return 'welcome';
    if (!wasSecondSent) return 'secondReply';
    if (!wasThirdSent) return 'thirdReply';
    if (!wasFourthSent) return 'fourthReply';
    if (!welcomeStageDone) return 'WAIT_FOR_WELCOME_CALL';
    if (!wasCodePromptSent) return 'codePrompt';
    if (
      codeStatus === 'approved' &&
      !wasCustomCallUsed &&
      !wasPostCodeReplySent
    ) {
      return 'postCodeReply';
    }
    if (
      wasWelcomeSent &&
      wasSecondSent &&
      wasThirdSent &&
      wasFourthSent &&
      welcomeStageDone &&
      wasCodePromptSent
    ) {
      return 'keywordReply';
    }
    return 'DONE';
  }

  private async fetchAuthoritativeConversation(
    sessionId: string,
  ): Promise<ConversationSummary | null> {
    let conv = sessionId === this.sessionId ? this.latestConvSummary : null;
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        const res = await this.fetchJson<{
          conversation: Record<string, unknown> | null;
        }>(`/api/conversations/${encodeURIComponent(sessionId)}`);
        conv = res.conversation
          ? normalizeServerConversation(sessionId, res.conversation)
          : null;
        if (sessionId === this.sessionId) {
          this.hasServerConvSnapshot = true;
          this.latestConvSummary = conv;
          this.emitCustomerConversation();
        }
      } catch (err) {
        if (!conv && !isPermanentClientError(err)) {
          throw err;
        }
      }
    }
    return conv;
  }

  private async getSequenceConfigWithOfflineFallback(
    key: SequenceKey,
  ): Promise<WelcomeConfig> {
    const shouldForceRefresh =
      typeof navigator === 'undefined' || navigator.onLine !== false;
    try {
      return await this.getSequenceConfig(key, false, shouldForceRefresh);
    } catch (err) {
      const cached = this.readSequenceCache(key);
      if (cached) return cached;
      throw err;
    }
  }

  private buildPendingEntriesForSequence(
    key: SequenceKey,
    items: WelcomeMessageItem[],
  ): PendingReplyItem[] {
    const idPrefixMap: Record<SequenceKey, string> = {
      welcome: 'wel',
      secondReply: 'seq2',
      thirdReply: 'seq3',
      fourthReply: 'seq4',
      afterCall: 'acall',
      repeatCall: 'rcall',
      codePrompt: 'cprompt',
      postCodeReply: 'pcode',
    };
    return items.map((item, i) => {
      const isLastItem = i === items.length - 1;
      const messageKind =
        key === 'codePrompt' && isLastItem ? 'codePrompt' : undefined;
      const sanitizedAudio =
        item.type === 'audio' && item.audio
          ? {
              storageId: item.audio.storageId,
              fileName: item.audio.fileName,
              mimeType: item.audio.mimeType,
              durationSec: item.audio.durationSec,
            }
          : undefined;
      return {
        id: createSafeId('pend'),
        msgId: createSafeId(idPrefixMap[key]),
        key,
        item: {
          id: item.id,
          type: item.type,
          text: item.text,
          audio: sanitizedAudio,
        },
        messageKind,
      };
    });
  }

  private async sendSingleSequenceItem(
    sessionId: string,
    key: AutoReplyDispatchKey,
    item: WelcomeMessageItem,
    messageKind?: 'standard' | 'codePrompt',
    explicitMsgId?: string,
    _checkExistingBeforeWrite = false,
    markStageComplete = false,
  ): Promise<void> {
    const idPrefixMap: Record<AutoReplyDispatchKey, string> = {
      welcome: 'wel',
      secondReply: 'seq2',
      thirdReply: 'seq3',
      fourthReply: 'seq4',
      afterCall: 'acall',
      repeatCall: 'rcall',
      codePrompt: 'cprompt',
      postCodeReply: 'pcode',
      keywordReply: 'kwrep',
    };
    const msgId = explicitMsgId || createSafeId(idPrefixMap[key]);
    const stageField =
      markStageComplete && key !== 'keywordReply'
        ? STAGE_COMPLETED_FIELD_MAP[key]
        : undefined;

    const payload: Record<string, unknown> = {
      id: msgId,
      sender: 'welcome',
      text: item.type === 'audio' ? '' : item.text.trim().slice(0, 4000),
      timestamp: Date.now(),
    };
    if (item.type === 'audio' && item.audio) {
      payload.audio = {
        storageId: item.audio.storageId,
        mimeType: item.audio.mimeType.slice(0, 100),
        durationSec: Math.max(
          0,
          Math.min(3600, Math.round(item.audio.durationSec)),
        ),
      };
    }
    if (messageKind === 'codePrompt') {
      payload.messageKind = 'codePrompt';
    }
    if (stageField) {
      payload.stageField = stageField;
    }

    this.convMutationEpoch += 1;
    const res = await this.fetchJson<{
      conversation: Record<string, unknown>;
      message: Record<string, unknown>;
    }>(`/api/conversations/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    this.convMutationEpoch += 1;

    if (sessionId === this.sessionId) {
      this.hasServerConvSnapshot = true;
      this.latestConvSummary = normalizeServerConversation(
        sessionId,
        res.conversation,
      );
      this.emitCustomerConversation();

      const [mapped] = await normalizeServerMessages([res.message]);
      if (mapped && !this.syncedMessages.some((m) => m.id === mapped.id)) {
        this.syncedMessages = [...this.syncedMessages, mapped];
        await saveCachedMessages(this.sessionId, this.syncedMessages);
      }
      await this.emitCustomerMessages();
    }
  }

  private schedulePendingResume(delayMs = 2500): void {
    if (this.resumeRetryTimer !== null) return;
    this.resumeRetryTimer = window.setTimeout(() => {
      this.resumeRetryTimer = null;
      void this.resumePendingReplies();
    }, delayMs);
  }

  private async drainPendingReplies(
    sessionId: string,
    epoch: number,
  ): Promise<void> {
    while (this.sequenceEpoch === epoch) {
      const rawQueue = loadPendingReplies(sessionId);
      if (rawQueue.length === 0) break;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new TypeError('Offline while draining auto-replies');
      }

      const welcomeIdx = rawQueue.findIndex((x) => x.key === 'welcome');
      const entry = welcomeIdx >= 0 ? rawQueue[welcomeIdx] : rawQueue[0];
      const remainingWithoutEntry = rawQueue.filter((x) => x.id !== entry.id);
      const isFinalItemForKey = !remainingWithoutEntry.some(
        (x) => x.key === entry.key,
      );

      this.setRemoteTyping(true);
      const delayMs = entry.item.type === 'audio' ? 5000 : 2000;
      const shouldContinue = await this.waitWithEpoch(delayMs, epoch);
      if (!shouldContinue) break;

      try {
        await this.sendSingleSequenceItem(
          sessionId,
          entry.key,
          entry.item,
          entry.messageKind,
          entry.msgId,
          false,
          isFinalItemForKey,
        );
      } catch (err) {
        if (isPermanentClientError(err)) {
          const filtered = loadPendingReplies(sessionId).filter(
            (x) => x.id !== entry.id,
          );
          savePendingReplies(sessionId, filtered);
          if (isFinalItemForKey && entry.key !== 'keywordReply') {
            try {
              await this.markStageCompletedStrict(sessionId, entry.key);
            } catch {
              // Ignore permanent failure
            }
          }
          continue;
        }
        throw err;
      }

      const after = loadPendingReplies(sessionId).filter(
        (x) => x.id !== entry.id,
      );
      savePendingReplies(sessionId, after);
    }
  }

  private async prepareNamedSequence(
    sessionId: string,
    key: 'afterCall' | 'repeatCall',
    epoch: number,
  ): Promise<boolean> {
    if (this.sequenceEpoch !== epoch) return false;
    savePendingStage(sessionId, key);

    const config = await this.getSequenceConfigWithOfflineFallback(key);
    if (this.sequenceEpoch !== epoch) return false;

    const itemsToSend = config.enabled
      ? config.messages.filter((item) =>
          item.type === 'audio'
            ? Boolean(item.audio?.storageId)
            : item.text.trim().length > 0,
        )
      : [];

    if (!config.enabled || itemsToSend.length === 0) {
      savePendingStage(sessionId, null);
      return false;
    }

    await this.ensureConversationOnServer();
    if (this.sequenceEpoch !== epoch) return false;

    const newEntries = this.buildPendingEntriesForSequence(key, itemsToSend);
    savePendingReplies(sessionId, [
      ...loadPendingReplies(sessionId),
      ...newEntries,
    ]);
    savePendingStage(sessionId, null);
    return true;
  }

  private async queueMatchedKeywordEntries(
    sessionId: string,
    customerText: string,
    epoch: number,
  ): Promise<boolean> {
    if (this.sequenceEpoch !== epoch || !customerText.trim()) return false;

    let config: KeywordRepliesConfig;
    const shouldForceRefresh =
      typeof navigator === 'undefined' || navigator.onLine !== false;
    try {
      config = await this.getKeywordRepliesConfig(false, shouldForceRefresh);
    } catch (err) {
      const cached = this.readKeywordRepliesCache();
      if (!cached) {
        throw err;
      }
      config = cached;
    }
    if (this.sequenceEpoch !== epoch) return false;

    const match = matchKeywordReplyRule(customerText, config);
    if (!match || match.activeMessages.length === 0) {
      return false;
    }

    const newEntries: PendingReplyItem[] = match.activeMessages.map((item) => {
      const sanitizedAudio =
        item.type === 'audio' && item.audio
          ? {
              storageId: item.audio.storageId,
              fileName: item.audio.fileName,
              mimeType: item.audio.mimeType,
              durationSec: item.audio.durationSec,
            }
          : undefined;
      return {
        id: createSafeId('kwpend'),
        msgId: createSafeId('kwrep'),
        key: 'keywordReply',
        item: {
          id: item.id,
          type: item.type,
          text: item.text,
          audio: sanitizedAudio,
        },
      };
    });

    const mergedPending = [...loadPendingReplies(sessionId), ...newEntries];
    savePendingReplies(sessionId, mergedPending);
    return true;
  }

  private async evaluateSingleCustomerMessage(
    sessionId: string,
    evalEntry: PendingCustomerEvaluation,
    epoch: number,
  ): Promise<void> {
    if (this.sequenceEpoch !== epoch) return;

    let conv = await this.fetchAuthoritativeConversation(sessionId);
    if (this.sequenceEpoch !== epoch) return;
    if (!conv) {
      removePendingEvaluationById(sessionId, evalEntry.id);
      return;
    }

    for (let step = 0; step < 8; step++) {
      if (this.sequenceEpoch !== epoch) return;

      const action = await this.resolveNextAutoReplyStep(sessionId, conv);
      if (this.sequenceEpoch !== epoch) return;

      if (action === 'WAIT_FOR_WELCOME_CALL' || action === 'DONE') {
        removePendingEvaluationById(sessionId, evalEntry.id);
        return;
      }

      if (action === 'keywordReply') {
        if (evalEntry.text.trim()) {
          const queued = await this.queueMatchedKeywordEntries(
            sessionId,
            evalEntry.text,
            epoch,
          );
          removePendingEvaluationById(sessionId, evalEntry.id);
          if (queued) {
            await this.drainPendingReplies(sessionId, epoch);
          }
        } else {
          removePendingEvaluationById(sessionId, evalEntry.id);
        }
        return;
      }

      if (!evalEntry.id) {
        savePendingStage(sessionId, action);
      }
      const config = await this.getSequenceConfigWithOfflineFallback(action);
      if (this.sequenceEpoch !== epoch) return;

      let itemsToSend = config.enabled
        ? config.messages.filter((item) =>
            item.type === 'audio'
              ? Boolean(item.audio?.storageId)
              : item.text.trim().length > 0,
          )
        : [];

      if (action === 'codePrompt' && config.enabled && itemsToSend.length === 0) {
        itemsToSend = [
          {
            id: 'default_code_prompt',
            type: 'text',
            text: 'Please enter your code number below and tap Apply.',
          },
        ];
      }

      if (!config.enabled || itemsToSend.length === 0) {
        const updatedConv = await this.markStageCompletedStrict(
          sessionId,
          action,
        );
        if (!evalEntry.id) {
          savePendingStage(sessionId, null);
        }
        if (updatedConv) {
          conv = updatedConv;
          continue;
        }
        removePendingEvaluationById(sessionId, evalEntry.id);
        return;
      }

      const newEntries = this.buildPendingEntriesForSequence(action, itemsToSend);
      savePendingReplies(sessionId, [
        ...loadPendingReplies(sessionId),
        ...newEntries,
      ]);
      if (!evalEntry.id) {
        savePendingStage(sessionId, null);
      }
      removePendingEvaluationById(sessionId, evalEntry.id);

      await this.drainPendingReplies(sessionId, epoch);
      return;
    }

    removePendingEvaluationById(sessionId, evalEntry.id);
  }

  private markLocalConversationBlocked(): void {
    savePendingReplies(this.sessionId, []);
    savePendingStage(this.sessionId, null);
    savePendingEvaluations(this.sessionId, []);
    this.setRemoteTyping(false);
    this.hasServerConvSnapshot = true;
    const base = this.latestConvSummary ?? {
      sessionId: this.sessionId,
      customerLabel: `Customer ${this.sessionId.slice(-4).toUpperCase()}`,
      lastMessageText: '',
      lastSender: 'customer' as const,
      messageCount: this.syncedMessages.length,
      unreadByAdmin: 0,
      welcomeSent: false,
      secondReplySent: false,
      thirdReplySent: false,
      fourthReplySent: false,
      welcomeCallUsed: false,
      codePromptSent: false,
      postCodeReplySent: false,
      submittedCode: '',
      codeStatus: 'none' as const,
      customCallVideoId: '',
      customCallVideoFileName: '',
      customCallVideoMimeType: 'video/mp4',
      customCallDurationMin: 0,
      customCallUsed: false,
      updatedAt: Date.now(),
    };
    this.latestConvSummary = {
      ...base,
      blocked: true,
      activeCallType: undefined,
      activeCallPhase: undefined,
      activeCallStartedAt: undefined,
      activeCallUpdatedAt: undefined,
    };
    this.emitCustomerConversation();
    void this.pullCustomerSessionFromHosting();
  }

  private async runAutoReplyPipeline(
    sessionId: string,
    epoch: number,
  ): Promise<void> {
    if (this.sequenceEpoch !== epoch || this.latestConvSummary?.blocked) return;

    await this.drainPendingReplies(sessionId, epoch);

    const leftoverStage = loadPendingStage(sessionId);
    if (
      this.sequenceEpoch === epoch &&
      (leftoverStage === 'afterCall' || leftoverStage === 'repeatCall')
    ) {
      const prepared = await this.prepareNamedSequence(
        sessionId,
        leftoverStage,
        epoch,
      );
      if (prepared) {
        await this.drainPendingReplies(sessionId, epoch);
      }
    } else if (this.sequenceEpoch === epoch && leftoverStage !== null) {
      // An earlier conversation stage failed before queueing items; ensure it finishes before new evaluations
      await this.evaluateSingleCustomerMessage(
        sessionId,
        {id: '', text: ''},
        epoch,
      );
    }

    while (this.sequenceEpoch === epoch) {
      if (this.latestConvSummary?.blocked) break;
      const evals = loadPendingEvaluations(sessionId);
      if (evals.length === 0) break;
      await this.evaluateSingleCustomerMessage(sessionId, evals[0], epoch);
      await this.drainPendingReplies(sessionId, epoch);
    }
  }

  private async enqueueCustomerAutoReplyCheck(
    sessionId: string,
    customerText: string,
  ): Promise<void> {
    if (this.latestConvSummary?.blocked) return;
    const evalEntry: PendingCustomerEvaluation = {
      id: createSafeId('eval'),
      text: customerText,
    };
    savePendingEvaluations(sessionId, [
      ...loadPendingEvaluations(sessionId),
      evalEntry,
    ]);

    const epoch = this.sequenceEpoch;
    const reservationId = createSafeId('seqres');
    this.activeSequenceReservations.add(reservationId);
    this.activeSequenceCount += 1;

    const task = this.sequenceQueue.then(async () => {
      try {
        await this.runAutoReplyPipeline(sessionId, epoch);
      } catch (err) {
        if (isPermanentClientError(err)) {
          removePendingEvaluationById(sessionId, evalEntry.id);
          savePendingStage(sessionId, null);
        } else if (
          this.sequenceEpoch === epoch &&
          (loadPendingReplies(sessionId).length > 0 ||
            loadPendingStage(sessionId) !== null ||
            loadPendingEvaluations(sessionId).length > 0) &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          this.schedulePendingResume(2500);
        }
      } finally {
        this.activeSequenceReservations.delete(reservationId);
        this.activeSequenceCount = Math.max(0, this.activeSequenceCount - 1);
        if (this.activeSequenceCount === 0 || this.sequenceEpoch !== epoch) {
          this.setRemoteTyping(false);
        }
      }
    });

    this.sequenceQueue = task.catch(() => {});
    await task;
  }

  private async resumePendingReplies(): Promise<void> {
    if (this.isResumingPending) return;
    const sessionId = this.sessionId;
    const pending = loadPendingReplies(sessionId);
    let pendingStage = loadPendingStage(sessionId);
    const pendingEvals = loadPendingEvaluations(sessionId);

    if (
      pending.length === 0 &&
      !pendingStage &&
      pendingEvals.length === 0 &&
      this.latestConvSummary &&
      this.latestConvSummary.messageCount > 0 &&
      this.latestConvSummary.welcomeSent !== true &&
      !this.latestConvSummary.lastCallAt
    ) {
      pendingStage = 'welcome';
      savePendingStage(sessionId, 'welcome');
    }

    if (
      pending.length === 0 &&
      !pendingStage &&
      pendingEvals.length === 0
    ) {
      return;
    }

    this.isResumingPending = true;
    const epoch = this.sequenceEpoch;
    const reservationId = createSafeId('seqres');
    this.activeSequenceReservations.add(reservationId);
    this.activeSequenceCount += 1;

    const task = this.sequenceQueue.then(async () => {
      try {
        await this.runAutoReplyPipeline(sessionId, epoch);
      } catch (err) {
        if (isPermanentClientError(err)) {
          savePendingReplies(sessionId, []);
          savePendingStage(sessionId, null);
          savePendingEvaluations(sessionId, []);
        } else if (
          this.sequenceEpoch === epoch &&
          (loadPendingReplies(sessionId).length > 0 ||
            loadPendingStage(sessionId) !== null ||
            loadPendingEvaluations(sessionId).length > 0) &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          this.schedulePendingResume(3000);
        }
      } finally {
        this.isResumingPending = false;
        this.activeSequenceReservations.delete(reservationId);
        this.activeSequenceCount = Math.max(0, this.activeSequenceCount - 1);
        if (this.activeSequenceCount === 0 || this.sequenceEpoch !== epoch) {
          this.setRemoteTyping(false);
        }
      }
    });

    this.sequenceQueue = task.catch(() => {});
    await task;
  }

  private async triggerSequence(
    sessionId: string,
    key: 'afterCall' | 'repeatCall',
  ): Promise<void> {
    const epoch = this.sequenceEpoch;
    const reservationId = createSafeId('seqres');
    this.activeSequenceReservations.add(reservationId);
    this.activeSequenceCount += 1;

    const task = this.sequenceQueue.then(async () => {
      try {
        await this.drainPendingReplies(sessionId, epoch);
        const prepared = await this.prepareNamedSequence(sessionId, key, epoch);
        if (prepared) {
          await this.drainPendingReplies(sessionId, epoch);
        }
        await this.runAutoReplyPipeline(sessionId, epoch);
      } catch (err) {
        if (isPermanentClientError(err)) {
          savePendingStage(sessionId, null);
        } else if (
          this.sequenceEpoch === epoch &&
          (loadPendingReplies(sessionId).length > 0 ||
            loadPendingStage(sessionId) !== null ||
            loadPendingEvaluations(sessionId).length > 0) &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          this.schedulePendingResume(2500);
        }
      } finally {
        this.activeSequenceReservations.delete(reservationId);
        this.activeSequenceCount = Math.max(0, this.activeSequenceCount - 1);
        if (this.activeSequenceCount === 0 || this.sequenceEpoch !== epoch) {
          this.setRemoteTyping(false);
        }
      }
    });

    this.sequenceQueue = task.catch(() => {});
    await task;
  }

  async sendAdminReply(sessionId: string, text: string): Promise<void> {
    const trimmed = text.trim().slice(0, 4000);
    if (!trimmed) return;
    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}/reply`,
      {
        method: 'POST',
        body: JSON.stringify({text: trimmed}),
      },
    );
    await this.notifyAdminThread(sessionId);
  }

  async sendAdminAudioReply(
    sessionId: string,
    audio: {
      storageId: string;
      mimeType: string;
      durationSec: number;
      fileName?: string;
    },
  ): Promise<void> {
    const storageId = audio.storageId.trim();
    if (!storageId) {
      throw new Error('Missing audio storage identifier.');
    }
    const mimeType = (audio.mimeType || 'audio/mpeg').slice(0, 100);
    const durationSec = Math.max(
      1,
      Math.min(3600, Math.round(audio.durationSec || 1)),
    );

    const exists = await mediaExistsOnHosting(storageId);
    if (!exists) {
      const blob = await getAudioBlob(storageId);
      if (!blob) {
        throw new Error('Audio data is not available locally.');
      }
      await uploadAudioToFirestore(storageId, blob, mimeType);
    }

    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}/reply`,
      {
        method: 'POST',
        body: JSON.stringify({
          audio: {
            storageId,
            mimeType,
            durationSec,
            fileName: audio.fileName,
          },
        }),
      },
    );
    await this.notifyAdminThread(sessionId);
  }

  async markConversationRead(sessionId: string): Promise<void> {
    try {
      await this.adminFetchJson(
        `/api/admin/conversations/${encodeURIComponent(sessionId)}/read`,
        {method: 'POST'},
      );
      await this.notifyAdminInbox();
    } catch {
      // Non-fatal
    }
  }

  async setConversationBlocked(
    sessionId: string,
    blocked: boolean,
  ): Promise<void> {
    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}/block`,
      {
        method: 'POST',
        body: JSON.stringify({blocked}),
      },
    );
    if (sessionId === this.sessionId) {
      await this.pullCustomerSessionFromHosting();
    }
    await this.notifyAdminThread(sessionId);
  }

  async clearConversation(sessionId: string): Promise<void> {
    if (sessionId === this.sessionId) {
      this.convMutationEpoch += 1;
      this.sequenceEpoch += 1;
      for (const timerId of this.sequenceTimers) {
        window.clearTimeout(timerId);
      }
      this.sequenceTimers = [];
      if (this.resumeRetryTimer !== null) {
        window.clearTimeout(this.resumeRetryTimer);
        this.resumeRetryTimer = null;
      }
      this.activeSequenceReservations.clear();
      this.setRemoteTyping(false);
      this.syncedMessages = [];
      this.hasServerConvSnapshot = false;
      this.latestConvSummary = null;
      this.emitCustomerConversation();
      await this.emitCustomerMessages();
    }
    await clearCustomerLocalHistory(sessionId);
    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}`,
      {method: 'DELETE'},
    );
    if (sessionId === this.sessionId) {
      this.convMutationEpoch += 1;
    }
    await this.notifyAdminThread(sessionId);
  }

  private getSequenceCacheKey(key: SequenceKey): string {
    return `${SEQUENCE_CACHE_PREFIX}${key}`;
  }

  private stripSequenceAudioUrls(cfg: WelcomeConfig): WelcomeConfig {
    return {
      enabled: cfg.enabled,
      messages: cfg.messages.map((m) => ({
        ...m,
        audio: m.audio ? {...m.audio, url: undefined} : undefined,
      })),
    };
  }

  private writeSequenceCache(key: SequenceKey, cfg: WelcomeConfig): void {
    const clean = this.stripSequenceAudioUrls(cfg);
    const cachedAt = Date.now();
    this.sequenceMemoryCache.set(this.getSequenceCacheKey(key), {
      config: clean,
      cachedAt,
    });
    try {
      window.localStorage.setItem(
        this.getSequenceCacheKey(key),
        JSON.stringify({config: clean, cachedAt}),
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  private readSequenceCache(key: SequenceKey): WelcomeConfig | null {
    const cacheKey = this.getSequenceCacheKey(key);
    const mem = this.sequenceMemoryCache.get(cacheKey);
    if (mem && Date.now() - mem.cachedAt < SEQUENCE_CACHE_TTL_MS) {
      return mem.config;
    }
    try {
      const raw = window.localStorage.getItem(cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        config?: WelcomeConfig;
        cachedAt?: number;
      };
      if (
        parsed?.config &&
        typeof parsed.cachedAt === 'number' &&
        Date.now() - parsed.cachedAt < SEQUENCE_CACHE_TTL_MS
      ) {
        this.sequenceMemoryCache.set(cacheKey, {
          config: parsed.config,
          cachedAt: parsed.cachedAt,
        });
        return parsed.config;
      }
    } catch {
      // Ignore malformed cache
    }
    return null;
  }

  private async hydrateSequenceAudioUrls(
    cfg: WelcomeConfig,
    resolveAudioUrls: boolean,
  ): Promise<WelcomeConfig> {
    if (!resolveAudioUrls) return cfg;
    const messages = await Promise.all(
      cfg.messages.map(async (item) => {
        if (item.type === 'audio' && item.audio?.storageId && !item.audio.url) {
          let url: string | undefined;
          try {
            url =
              (await resolveFirestoreAudioUrl(
                item.audio.storageId,
                item.audio.mimeType,
              )) ?? undefined;
          } catch {
            url = undefined;
          }
          return {
            ...item,
            audio: {...item.audio, url},
          };
        }
        return item;
      }),
    );
    return {enabled: cfg.enabled, messages};
  }

  async getSequenceConfig(
    key: SequenceKey,
    resolveAudioUrls = true,
    forceRefresh = false,
  ): Promise<WelcomeConfig> {
    if (!forceRefresh) {
      const cached = this.readSequenceCache(key);
      if (cached) {
        return this.hydrateSequenceAudioUrls(cached, resolveAudioUrls);
      }
    }

    const data = await this.fetchJson<{
      enabled?: boolean;
      messages?: WelcomeMessageItem[];
    }>(`/api/settings/sequences/${encodeURIComponent(key)}`);

    const baseConfig: WelcomeConfig = {
      enabled: typeof data.enabled === 'boolean' ? data.enabled : true,
      messages: Array.isArray(data.messages) ? data.messages : [],
    };
    this.writeSequenceCache(key, baseConfig);
    return this.hydrateSequenceAudioUrls(baseConfig, resolveAudioUrls);
  }

  async saveSequenceConfig(
    key: SequenceKey,
    config: WelcomeConfig,
  ): Promise<WelcomeConfig> {
    for (const item of config.messages) {
      if (item.type === 'audio' && item.audio?.storageId) {
        const exists = await mediaExistsOnHosting(item.audio.storageId);
        if (!exists) {
          const blob = await getAudioBlob(item.audio.storageId);
          if (blob) {
            await uploadAudioToFirestore(
              item.audio.storageId,
              blob,
              item.audio.mimeType,
            );
          }
        }
      }
    }

    const clean = this.stripSequenceAudioUrls(config);
    const savedRaw = await this.adminFetchJson<{
      enabled?: boolean;
      messages?: WelcomeMessageItem[];
    }>(`/api/admin/settings/sequences/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify(clean),
    });

    const savedConfig: WelcomeConfig = {
      enabled:
        typeof savedRaw.enabled === 'boolean'
          ? savedRaw.enabled
          : config.enabled,
      messages: Array.isArray(savedRaw.messages)
        ? savedRaw.messages
        : clean.messages,
    };
    this.writeSequenceCache(key, savedConfig);
    return this.hydrateSequenceAudioUrls(savedConfig, true);
  }

  getWelcomeConfig(): Promise<WelcomeConfig> {
    return this.getSequenceConfig('welcome');
  }

  saveWelcomeConfig(config: WelcomeConfig): Promise<WelcomeConfig> {
    return this.saveSequenceConfig('welcome', config);
  }

  getSecondReplyConfig(): Promise<WelcomeConfig> {
    return this.getSequenceConfig('secondReply');
  }

  saveSecondReplyConfig(config: WelcomeConfig): Promise<WelcomeConfig> {
    return this.saveSequenceConfig('secondReply', config);
  }

  getThirdReplyConfig(): Promise<WelcomeConfig> {
    return this.getSequenceConfig('thirdReply');
  }

  saveThirdReplyConfig(config: WelcomeConfig): Promise<WelcomeConfig> {
    return this.saveSequenceConfig('thirdReply', config);
  }

  getFourthReplyConfig(): Promise<WelcomeConfig> {
    return this.getSequenceConfig('fourthReply');
  }

  saveFourthReplyConfig(config: WelcomeConfig): Promise<WelcomeConfig> {
    return this.saveSequenceConfig('fourthReply', config);
  }

  private normalizeKeywordRepliesConfig(
    raw: Record<string, unknown> | null | undefined,
  ): KeywordRepliesConfig {
    const enabled =
      typeof raw?.enabled === 'boolean' ? raw.enabled : true;
    const rawRules = Array.isArray(raw?.rules) ? raw.rules : [];
    const rules: KeywordReplyRule[] = [];

    for (const r of rawRules) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const id =
        typeof obj.id === 'string' && obj.id.trim()
          ? obj.id.trim()
          : createSafeId('kwrule');
      const title = typeof obj.title === 'string' ? obj.title : '';
      const ruleEnabled =
        typeof obj.enabled === 'boolean' ? obj.enabled : true;
      const keywords = Array.isArray(obj.keywords)
        ? obj.keywords.filter(
            (k): k is string => typeof k === 'string' && k.trim().length > 0,
          )
        : [];
      const messages = Array.isArray(obj.messages)
        ? (obj.messages as WelcomeMessageItem[])
        : [];
      const updatedAt =
        typeof obj.updatedAt === 'number' ? obj.updatedAt : undefined;
      rules.push({
        id,
        enabled: ruleEnabled,
        title,
        keywords,
        messages,
        updatedAt,
      });
    }

    return {
      enabled,
      rules,
      updatedAt:
        typeof raw?.updatedAt === 'number' ? raw.updatedAt : undefined,
    };
  }

  private stripKeywordRepliesAudioUrls(
    cfg: KeywordRepliesConfig,
  ): KeywordRepliesConfig {
    return {
      enabled: Boolean(cfg.enabled),
      rules: cfg.rules.map((rule) => ({
        ...rule,
        messages: rule.messages.map((m) => ({
          ...m,
          audio: m.audio ? {...m.audio, url: undefined} : undefined,
        })),
      })),
      updatedAt: cfg.updatedAt,
    };
  }

  private writeKeywordRepliesCache(cfg: KeywordRepliesConfig): void {
    const clean = this.stripKeywordRepliesAudioUrls(cfg);
    const cachedAt = Date.now();
    this.keywordRepliesMemoryCache = {config: clean, cachedAt};
    try {
      window.localStorage.setItem(
        KEYWORD_REPLIES_CACHE_KEY,
        JSON.stringify({config: clean, cachedAt}),
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  private readKeywordRepliesCache(): KeywordRepliesConfig | null {
    if (
      this.keywordRepliesMemoryCache &&
      Date.now() - this.keywordRepliesMemoryCache.cachedAt <
        KEYWORD_REPLIES_CACHE_TTL_MS
    ) {
      return this.keywordRepliesMemoryCache.config;
    }
    try {
      const raw = window.localStorage.getItem(KEYWORD_REPLIES_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        config?: Record<string, unknown>;
        cachedAt?: number;
      };
      if (
        parsed?.config &&
        typeof parsed.cachedAt === 'number' &&
        Date.now() - parsed.cachedAt < KEYWORD_REPLIES_CACHE_TTL_MS
      ) {
        const normalized = this.normalizeKeywordRepliesConfig(parsed.config);
        this.keywordRepliesMemoryCache = {
          config: normalized,
          cachedAt: parsed.cachedAt,
        };
        return normalized;
      }
    } catch {
      // Ignore malformed cache
    }
    return null;
  }

  private async hydrateKeywordRepliesAudioUrls(
    cfg: KeywordRepliesConfig,
    resolveAudioUrls: boolean,
  ): Promise<KeywordRepliesConfig> {
    if (!resolveAudioUrls) return cfg;
    const rules = await Promise.all(
      cfg.rules.map(async (rule) => {
        const hydrated = await this.hydrateSequenceAudioUrls(
          {enabled: rule.enabled, messages: rule.messages},
          true,
        );
        return {...rule, messages: hydrated.messages};
      }),
    );
    return {
      enabled: cfg.enabled,
      rules,
      updatedAt: cfg.updatedAt,
    };
  }

  async getKeywordRepliesConfig(
    resolveAudioUrls = true,
    forceRefresh = false,
  ): Promise<KeywordRepliesConfig> {
    if (!forceRefresh) {
      const cached = this.readKeywordRepliesCache();
      if (cached) {
        return this.hydrateKeywordRepliesAudioUrls(cached, resolveAudioUrls);
      }
    }

    const raw = await this.fetchJson<Record<string, unknown>>(
      '/api/settings/keyword-replies',
    );
    const normalized = this.normalizeKeywordRepliesConfig(raw);
    this.writeKeywordRepliesCache(normalized);
    return this.hydrateKeywordRepliesAudioUrls(normalized, resolveAudioUrls);
  }

  async saveKeywordRepliesConfig(
    config: KeywordRepliesConfig,
  ): Promise<KeywordRepliesConfig> {
    for (const rule of config.rules) {
      for (const item of rule.messages) {
        if (item.type === 'audio' && item.audio?.storageId) {
          const exists = await mediaExistsOnHosting(item.audio.storageId);
          if (!exists) {
            const blob = await getAudioBlob(item.audio.storageId);
            if (blob) {
              await uploadAudioToFirestore(
                item.audio.storageId,
                blob,
                item.audio.mimeType,
              );
            }
          }
        }
      }
    }

    const clean = this.stripKeywordRepliesAudioUrls(config);
    const savedRaw = await this.adminFetchJson<Record<string, unknown>>(
      '/api/admin/settings/keyword-replies',
      {
        method: 'PUT',
        body: JSON.stringify(clean),
      },
    );
    const normalized = this.normalizeKeywordRepliesConfig(savedRaw);
    this.writeKeywordRepliesCache(normalized);
    return this.hydrateKeywordRepliesAudioUrls(normalized, true);
  }

  private computeBrandSignature(profile: BrandProfile): string {
    return `${profile.displayName}::${profile.appName || ''}::${profile.logoDataUrl}::${profile.appIconDataUrl || ''}::${profile.updatedAt || 0}`;
  }

  private computeWelcomeCallSignature(config: WelcomeCallConfig): string {
    return `${config.enabled ? 1 : 0}::${config.videoId}::${config.videoMimeType}::${config.videoDurationSec}::${config.callDurationSec}::${config.ringDurationSec}::${config.updatedAt || 0}`;
  }

  private computeApkSignature(info: AndroidApkConfig): string {
    return `${info.available ? 1 : 0}::${info.enabled ? 1 : 0}::${info.fileId}::${info.fileName}::${info.appName}::${info.version}::${info.sizeBytes}::${info.updatedAt}`;
  }

  private handleSettingsSyncEvent = (): void => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    this.triggerAllActiveSettingsRefresh();
  };

  private triggerAllActiveSettingsRefresh(): void {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }
    if (this.brandListeners.size > 0) {
      void this.refreshBrandProfileFromHosting();
    }
    if (this.welcomeCallListeners.size > 0) {
      void this.refreshWelcomeCallConfigFromHosting();
    }
    if (this.apkListeners.size > 0) {
      void this.refreshApkInfoFromHosting();
    }
  }

  private startSettingsSyncIfNeeded(): void {
    if (
      this.brandListeners.size === 0 &&
      this.welcomeCallListeners.size === 0 &&
      this.apkListeners.size === 0
    ) {
      return;
    }
    if (typeof window !== 'undefined' && !this.settingsSyncListenersAttached) {
      this.settingsSyncListenersAttached = true;
      window.addEventListener('focus', this.handleSettingsSyncEvent);
      window.addEventListener('online', this.handleSettingsSyncEvent);
      if (typeof document !== 'undefined') {
        document.addEventListener(
          'visibilitychange',
          this.handleSettingsSyncEvent,
        );
      }
    }
    if (this.settingsSyncTimer === null && typeof window !== 'undefined') {
      this.settingsSyncTimer = window.setInterval(() => {
        if (
          typeof document !== 'undefined' &&
          document.visibilityState !== 'visible'
        ) {
          return;
        }
        this.triggerAllActiveSettingsRefresh();
      }, LIVE_SETTINGS_SYNC_INTERVAL_MS);
    }
  }

  private stopSettingsSyncIfIdle(): void {
    if (
      this.brandListeners.size > 0 ||
      this.welcomeCallListeners.size > 0 ||
      this.apkListeners.size > 0
    ) {
      return;
    }
    if (this.settingsSyncTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.settingsSyncTimer);
      this.settingsSyncTimer = null;
    }
    if (this.settingsSyncListenersAttached && typeof window !== 'undefined') {
      this.settingsSyncListenersAttached = false;
      window.removeEventListener('focus', this.handleSettingsSyncEvent);
      window.removeEventListener('online', this.handleSettingsSyncEvent);
      if (typeof document !== 'undefined') {
        document.removeEventListener(
          'visibilitychange',
          this.handleSettingsSyncEvent,
        );
      }
    }
  }

  private parseWelcomeCallData(
    data: Record<string, unknown> | undefined,
  ): WelcomeCallConfig {
    const enabled =
      typeof data?.enabled === 'boolean' ? data.enabled : true;
    const videoId = typeof data?.videoId === 'string' ? data.videoId : '';
    const videoFileName =
      typeof data?.videoFileName === 'string' ? data.videoFileName : '';
    const videoMimeType =
      typeof data?.videoMimeType === 'string' && data.videoMimeType
        ? data.videoMimeType
        : 'video/mp4';
    const videoDurationSec =
      typeof data?.videoDurationSec === 'number' ? data.videoDurationSec : 0;
    const callDurationSec =
      typeof data?.callDurationSec === 'number'
        ? Math.max(5, Math.min(300, Math.round(data.callDurationSec)))
        : 30;
    const ringDurationSec =
      typeof data?.ringDurationSec === 'number'
        ? Math.max(1, Math.min(30, Math.round(data.ringDurationSec)))
        : 5;
    const updatedAt =
      typeof data?.updatedAt === 'number' ? data.updatedAt : undefined;

    return {
      enabled,
      videoId,
      videoFileName,
      videoMimeType,
      videoDurationSec,
      callDurationSec,
      ringDurationSec,
      updatedAt,
    };
  }

  private async refreshWelcomeCallConfigFromHosting(): Promise<void> {
    if (this.welcomeCallRefreshInFlight) {
      return this.welcomeCallRefreshInFlight;
    }
    const task = (async () => {
      try {
        const raw = await this.fetchJson<Record<string, unknown>>(
          '/api/settings/welcome-call',
        );
        const parsed = this.parseWelcomeCallData(raw);
        try {
          window.localStorage.setItem(
            WELCOME_CALL_CACHE_KEY,
            JSON.stringify({...parsed, _fetchedAt: Date.now()}),
          );
        } catch {
          // Ignore storage quota errors
        }

        const nextSig = this.computeWelcomeCallSignature(parsed);
        const changed = nextSig !== this.lastWelcomeCallSignature;
        if (changed) {
          this.lastWelcomeCallSignature = nextSig;
          this.welcomeCallListeners.forEach((cb) => cb(parsed));
        }

        if (parsed.videoId) {
          const fastUrl = await resolveVideoUrlFast(parsed.videoId).catch(
            () => null,
          );
          if (changed && fastUrl) {
            this.welcomeCallListeners.forEach((cb) =>
              cb({...parsed, videoUrl: fastUrl}),
            );
          }
          if (parsed.enabled) {
            const cachedBlobUrl = await prefetchVideoForInstantPlayback(
              parsed.videoId,
            ).catch(() => null);
            if (cachedBlobUrl && cachedBlobUrl !== fastUrl) {
              this.welcomeCallListeners.forEach((cb) =>
                cb({...parsed, videoUrl: cachedBlobUrl}),
              );
            }
          }
        }
      } catch {
        // Keep cached config when offline
      } finally {
        this.welcomeCallRefreshInFlight = null;
      }
    })();

    this.welcomeCallRefreshInFlight = task;
    return task;
  }

  async getWelcomeCallConfig(): Promise<WelcomeCallConfig> {
    const raw = await this.fetchJson<Record<string, unknown>>(
      '/api/settings/welcome-call',
    );
    const parsed = this.parseWelcomeCallData(raw);
    try {
      window.localStorage.setItem(
        WELCOME_CALL_CACHE_KEY,
        JSON.stringify({...parsed, _fetchedAt: Date.now()}),
      );
    } catch {
      // Ignore storage quota errors
    }
    this.lastWelcomeCallSignature = this.computeWelcomeCallSignature(parsed);
    if (parsed.videoId) {
      parsed.videoUrl =
        (await resolveVideoUrlFast(parsed.videoId).catch(() => null)) ??
        undefined;
      if (parsed.enabled) {
        void prefetchVideoForInstantPlayback(parsed.videoId);
      }
    }
    return parsed;
  }

  async saveWelcomeCallConfig(
    config: WelcomeCallConfig,
  ): Promise<WelcomeCallConfig> {
    const videoId = config.videoId.trim();
    const videoMimeType = (config.videoMimeType || 'video/mp4').slice(0, 100);
    const videoFileName = (config.videoFileName || '').slice(0, 200);
    const videoDurationSec = Math.max(
      0,
      Math.min(3600, Math.round(config.videoDurationSec || 0)),
    );
    const callDurationSec = Math.max(
      5,
      Math.min(300, Math.round(config.callDurationSec || 30)),
    );
    const ringDurationSec = Math.max(
      1,
      Math.min(30, Math.round(config.ringDurationSec || 5)),
    );

    if (videoId) {
      const exists = await mediaExistsOnHosting(videoId);
      if (!exists) {
        const blob = await getMediaBlob(videoId);
        if (blob) {
          await uploadVideoToFirestore(videoId, blob, videoMimeType);
        }
      }
    }

    const savedRaw = await this.adminFetchJson<Record<string, unknown>>(
      '/api/admin/settings/welcome-call',
      {
        method: 'PUT',
        body: JSON.stringify({
          enabled: Boolean(config.enabled),
          videoId,
          videoFileName,
          videoMimeType,
          videoDurationSec,
          callDurationSec,
          ringDurationSec,
        }),
      },
    );

    const savedBase = this.parseWelcomeCallData(savedRaw);
    if (!savedBase.updatedAt) {
      savedBase.updatedAt = Date.now();
    }
    this.lastWelcomeCallSignature = this.computeWelcomeCallSignature(savedBase);
    try {
      window.localStorage.setItem(
        WELCOME_CALL_CACHE_KEY,
        JSON.stringify({...savedBase, _fetchedAt: Date.now()}),
      );
    } catch {
      // Ignore storage quota errors
    }

    const videoUrl = savedBase.videoId
      ? ((await resolveVideoUrlFast(savedBase.videoId).catch(
          () => undefined,
        )) ?? undefined)
      : undefined;
    const saved: WelcomeCallConfig = {...savedBase, videoUrl};
    this.welcomeCallListeners.forEach((cb) => cb(saved));
    return saved;
  }

  subscribeWelcomeCallConfig(
    listener: (config: WelcomeCallConfig) => void,
  ): UnsubscribeFn {
    this.welcomeCallListeners.add(listener);
    let active = true;

    try {
      const cachedRaw = window.localStorage.getItem(WELCOME_CALL_CACHE_KEY);
      if (cachedRaw) {
        const rawObj = JSON.parse(cachedRaw) as Record<string, unknown> & {
          _fetchedAt?: number;
        };
        const parsed = this.parseWelcomeCallData(rawObj);
        if (!this.lastWelcomeCallSignature) {
          this.lastWelcomeCallSignature =
            this.computeWelcomeCallSignature(parsed);
        }
        listener(parsed);
        if (parsed.videoId) {
          void resolveVideoUrlFast(parsed.videoId)
            .then((url) => {
              if (active && url) {
                listener({...parsed, videoUrl: url});
              }
            })
            .catch(() => {});
          if (parsed.enabled) {
            void prefetchVideoForInstantPlayback(parsed.videoId);
          }
        }
      }
    } catch {
      // Ignore malformed cache
    }

    void this.refreshWelcomeCallConfigFromHosting();
    this.startSettingsSyncIfNeeded();

    return () => {
      active = false;
      this.welcomeCallListeners.delete(listener);
      this.stopSettingsSyncIfIdle();
    };
  }

  async hasCompletedFourReplies(): Promise<boolean> {
    if (this.latestConvSummary) {
      return Boolean(
        this.latestConvSummary.welcomeSent &&
          this.latestConvSummary.secondReplySent &&
          this.latestConvSummary.thirdReplySent &&
          this.latestConvSummary.fourthReplySent,
      );
    }
    try {
      const res = await this.fetchJson<{
        conversation: Record<string, unknown> | null;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}`);
      if (!res.conversation) return false;
      const summary = normalizeServerConversation(
        this.sessionId,
        res.conversation,
      );
      this.hasServerConvSnapshot = true;
      this.latestConvSummary = summary;
      return Boolean(
        summary.welcomeSent &&
          summary.secondReplySent &&
          summary.thirdReplySent &&
          summary.fourthReplySent,
      );
    } catch {
      return false;
    }
  }

  async hasUsedWelcomeCall(): Promise<boolean> {
    const cacheKey = `${WELCOME_CALL_USED_PREFIX}${this.sessionId}`;
    try {
      if (window.localStorage.getItem(cacheKey) === '1') {
        return true;
      }
    } catch {
      // Ignore storage errors
    }

    if (this.hasServerConvSnapshot) {
      const used = Boolean(this.latestConvSummary?.welcomeCallUsed);
      if (used) {
        try {
          window.localStorage.setItem(cacheKey, '1');
        } catch {
          // Ignore storage errors
        }
      }
      return used;
    }

    try {
      const res = await this.fetchJson<{
        conversation: Record<string, unknown> | null;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}`);
      const used = Boolean(res.conversation?.welcomeCallUsed);
      if (used) {
        try {
          window.localStorage.setItem(cacheKey, '1');
        } catch {
          // Ignore storage errors
        }
      }
      return used;
    } catch {
      return false;
    }
  }

  async markWelcomeCallUsed(): Promise<void> {
    const cacheKey = `${WELCOME_CALL_USED_PREFIX}${this.sessionId}`;
    try {
      window.localStorage.setItem(cacheKey, '1');
    } catch {
      // Ignore storage access errors
    }
    if (this.latestConvSummary) {
      this.latestConvSummary = {
        ...this.latestConvSummary,
        welcomeCallUsed: true,
      };
      this.emitCustomerConversation();
    }

    try {
      this.convMutationEpoch += 1;
      const res = await this.fetchJson<{
        conversation: Record<string, unknown>;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/stage`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({welcomeCallUsed: true}),
      });
      this.convMutationEpoch += 1;
      this.hasServerConvSnapshot = true;
      this.latestConvSummary = normalizeServerConversation(
        this.sessionId,
        res.conversation,
      );
      this.emitCustomerConversation();
    } catch {
      // Non-fatal if offline; localStorage already tracks repeat calls on this browser
    }
  }

  async triggerCallFollowUp(kind: 'afterCall' | 'repeatCall'): Promise<void> {
    await this.triggerSequence(this.sessionId, kind);
  }

  async submitCustomerCode(code: string): Promise<void> {
    if (this.latestConvSummary?.blocked) {
      throw new HttpStatusError(
        'You have been blocked from sending messages.',
        403,
      );
    }
    const cleanCode = code.trim().slice(0, 64);
    if (!cleanCode) {
      throw new Error('Please enter a valid code number.');
    }

    this.convMutationEpoch += 1;
    let res: {conversation: Record<string, unknown>};
    try {
      res = await this.fetchJson<{
        conversation: Record<string, unknown>;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/code`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({code: cleanCode}),
      });
    } catch (err) {
      this.convMutationEpoch += 1;
      if (err instanceof HttpStatusError && err.status === 403) {
        this.markLocalConversationBlocked();
      }
      throw err;
    }
    this.convMutationEpoch += 1;

    this.hasServerConvSnapshot = true;
    this.latestConvSummary = normalizeServerConversation(
      this.sessionId,
      res.conversation,
    );
    this.emitCustomerConversation();
  }

  async getActiveCustomCall(): Promise<CustomCustomerCall | null> {
    try {
      if (!this.hasServerConvSnapshot) {
        await this.pullCustomerSessionFromHosting();
      }
      const conv = this.latestConvSummary;
      if (!conv) return null;
      if (conv.codeStatus !== 'approved' || conv.customCallUsed) {
        return null;
      }
      const videoId = conv.customCallVideoId.trim();
      const durationMin = conv.customCallDurationMin;
      if (!videoId || durationMin < 1) {
        return null;
      }
      const videoMimeType = conv.customCallVideoMimeType || 'video/mp4';
      const videoFileName = conv.customCallVideoFileName || 'Video';

      const videoUrl =
        (await resolveVideoUrlFast(videoId, {prefetchInBackground: false}).catch(
          () => null,
        )) ?? undefined;

      return {
        videoId,
        videoFileName,
        videoMimeType,
        durationMin,
        videoUrl,
      };
    } catch {
      return null;
    }
  }

  async markCustomCallUsed(): Promise<void> {
    if (this.latestConvSummary) {
      this.latestConvSummary = {
        ...this.latestConvSummary,
        customCallUsed: true,
      };
      this.emitCustomerConversation();
    }
    try {
      this.convMutationEpoch += 1;
      const res = await this.fetchJson<{
        conversation: Record<string, unknown>;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/stage`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({customCallUsed: true}),
      });
      this.convMutationEpoch += 1;
      this.hasServerConvSnapshot = true;
      this.latestConvSummary = normalizeServerConversation(
        this.sessionId,
        res.conversation,
      );
      this.emitCustomerConversation();
    } catch {
      // Non-fatal if offline
    }
  }

  async approveCustomerCustomCall(
    sessionId: string,
    config: CustomCustomerCall,
  ): Promise<void> {
    const videoId = config.videoId.trim();
    const videoMimeType = (config.videoMimeType || 'video/mp4').slice(0, 100);
    const videoFileName = (config.videoFileName || '').slice(0, 200);
    const durationMin = Math.max(
      1,
      Math.min(180, Math.round(config.durationMin || 5)),
    );

    if (!videoId) {
      throw new Error('Please upload or select a video before accepting.');
    }

    const exists = await mediaExistsOnHosting(videoId);
    if (!exists) {
      const blob = await getMediaBlob(videoId);
      if (blob) {
        await uploadVideoToFirestore(videoId, blob, videoMimeType);
      } else {
        throw new Error(
          'Selected video is not available on hosting storage. Please upload it again to the gallery.',
        );
      }
    }

    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}/custom-call`,
      {
        method: 'POST',
        body: JSON.stringify({
          action: 'approve',
          videoId,
          videoFileName,
          videoMimeType,
          durationMin,
        }),
      },
    );
    await this.notifyAdminThread(sessionId);
  }

  async rejectCustomerCode(sessionId: string): Promise<void> {
    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}/custom-call`,
      {
        method: 'POST',
        body: JSON.stringify({action: 'reject'}),
      },
    );
    await this.notifyAdminThread(sessionId);
  }

  async revokeCustomerCustomCall(sessionId: string): Promise<void> {
    await this.adminFetchJson(
      `/api/admin/conversations/${encodeURIComponent(sessionId)}/custom-call`,
      {
        method: 'POST',
        body: JSON.stringify({action: 'revoke'}),
      },
    );
    await this.notifyAdminThread(sessionId);
  }

  async updateCustomerActiveCallStatus(input: {
    active: boolean;
    callType?: CallLogType;
    phase?: 'ringing' | 'connecting' | 'connected';
  }): Promise<void> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    try {
      const res = await this.fetchJson<{
        conversation?: Record<string, unknown> | null;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/call-status`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(input),
      });
      if (res.conversation) {
        this.hasServerConvSnapshot = true;
        this.latestConvSummary = normalizeServerConversation(
          this.sessionId,
          res.conversation,
        );
        this.emitCustomerConversation();
      }
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 403) {
        this.markLocalConversationBlocked();
      }
    }
  }

  signalCallEndedBeacon(): void {
    const url = `/api/conversations/${encodeURIComponent(this.sessionId)}/call-status`;
    const bodyText = JSON.stringify({active: false});
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([bodyText], {type: 'application/json'});
        if (navigator.sendBeacon(url, blob)) {
          return;
        }
      }
      if (typeof fetch === 'function') {
        void fetch(url, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: bodyText,
          keepalive: true,
        }).catch(() => {});
      }
    } catch {
      // Non-fatal on unload
    }
  }

  async logCustomerCall(
    callType: CallLogType,
    durationSec: number,
    outcome: CallLogOutcome,
  ): Promise<void> {
    const safeSec = Math.max(0, Math.min(14400, Math.round(durationSec || 0)));
    try {
      this.convMutationEpoch += 1;
      const res = await this.fetchJson<{
        conversation: Record<string, unknown>;
      }>(`/api/conversations/${encodeURIComponent(this.sessionId)}/calls`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          callType,
          durationSec: safeSec,
          outcome,
        }),
      });
      this.convMutationEpoch += 1;
      this.hasServerConvSnapshot = true;
      this.latestConvSummary = normalizeServerConversation(
        this.sessionId,
        res.conversation,
      );
      this.emitCustomerConversation();
      await this.pullCustomerSessionFromHosting();
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 403) {
        this.markLocalConversationBlocked();
      }
      // Non-fatal if offline when call disconnects
    }
  }

  private async refreshBrandProfileFromHosting(): Promise<void> {
    if (this.brandRefreshInFlight) {
      return this.brandRefreshInFlight;
    }
    const task = (async () => {
      try {
        const data = await this.fetchJson<Record<string, unknown>>(
          '/api/settings/branding',
        );
        const next: BrandProfile = {
          displayName:
            typeof data.displayName === 'string' ? data.displayName : '',
          appName: typeof data.appName === 'string' ? data.appName : '',
          logoDataUrl:
            typeof data.logoDataUrl === 'string' ? data.logoDataUrl : '',
          appIconDataUrl:
            typeof data.appIconDataUrl === 'string'
              ? data.appIconDataUrl
              : '',
          updatedAt:
            typeof data.updatedAt === 'number' ? data.updatedAt : undefined,
        };
        try {
          window.localStorage.setItem(
            BRAND_CACHE_KEY,
            JSON.stringify({...next, _fetchedAt: Date.now()}),
          );
        } catch {
          // Ignore storage quota errors
        }
        const nextSig = this.computeBrandSignature(next);
        if (nextSig !== this.lastBrandSignature) {
          this.lastBrandSignature = nextSig;
          this.brandListeners.forEach((cb) => cb(next));
        }
      } catch {
        // Keep cached or default branding if offline
      } finally {
        this.brandRefreshInFlight = null;
      }
    })();

    this.brandRefreshInFlight = task;
    return task;
  }

  subscribeBrandProfile(
    listener: (profile: BrandProfile) => void,
  ): UnsubscribeFn {
    this.brandListeners.add(listener);

    try {
      const cachedRaw = window.localStorage.getItem(BRAND_CACHE_KEY);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as Partial<BrandProfile> & {
          _fetchedAt?: number;
        };
        const cachedProfile: BrandProfile = {
          displayName:
            typeof parsed.displayName === 'string' ? parsed.displayName : '',
          appName: typeof parsed.appName === 'string' ? parsed.appName : '',
          logoDataUrl:
            typeof parsed.logoDataUrl === 'string' ? parsed.logoDataUrl : '',
          appIconDataUrl:
            typeof parsed.appIconDataUrl === 'string'
              ? parsed.appIconDataUrl
              : '',
          updatedAt:
            typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
        };
        if (!this.lastBrandSignature) {
          this.lastBrandSignature = this.computeBrandSignature(cachedProfile);
        }
        listener(cachedProfile);
      }
    } catch {
      // Ignore malformed cache
    }

    void this.refreshBrandProfileFromHosting();
    this.startSettingsSyncIfNeeded();

    return () => {
      this.brandListeners.delete(listener);
      this.stopSettingsSyncIfIdle();
    };
  }

  async saveBrandProfile(profile: BrandProfile): Promise<BrandProfile> {
    const displayName = profile.displayName.trim().slice(0, 64);
    const appName = (profile.appName || '').trim().slice(0, 64);
    let logoDataUrl = profile.logoDataUrl.trim();
    if (logoDataUrl) {
      logoDataUrl = await compressLogoForFirestore(logoDataUrl);
      if (logoDataUrl.length > 500_000) {
        throw new Error('Logo image is too large.');
      }
    }

    let appIconDataUrl = (profile.appIconDataUrl || '').trim();
    if (appIconDataUrl) {
      appIconDataUrl = await compressAppIconPngForFirestore(appIconDataUrl);
      if (appIconDataUrl.length > 500_000) {
        throw new Error('App icon image is too large.');
      }
    }

    const res = await this.adminFetchJson<Record<string, unknown>>(
      '/api/admin/settings/branding',
      {
        method: 'PUT',
        body: JSON.stringify({
          displayName,
          appName,
          logoDataUrl,
          appIconDataUrl,
        }),
      },
    );

    const saved: BrandProfile = {
      displayName:
        typeof res.displayName === 'string' ? res.displayName : displayName,
      appName: typeof res.appName === 'string' ? res.appName : appName,
      logoDataUrl:
        typeof res.logoDataUrl === 'string' ? res.logoDataUrl : logoDataUrl,
      appIconDataUrl:
        typeof res.appIconDataUrl === 'string'
          ? res.appIconDataUrl
          : appIconDataUrl,
      updatedAt:
        typeof res.updatedAt === 'number' ? res.updatedAt : Date.now(),
    };

    this.lastBrandSignature = this.computeBrandSignature(saved);
    try {
      window.localStorage.setItem(
        BRAND_CACHE_KEY,
        JSON.stringify({...saved, _fetchedAt: Date.now()}),
      );
    } catch {
      // Ignore storage quota errors
    }
    this.brandListeners.forEach((cb) => cb(saved));
    return saved;
  }

  async recordPwaInstall(
    platform: PwaInstallPlatform,
    source: PwaInstallSource,
  ): Promise<void> {
    if (typeof window === 'undefined') return;
    const installId = getOrCreatePwaInstallId();
    const cacheKey = `${PWA_INSTALL_SYNCED_PREFIX}${installId}_${source}`;
    try {
      if (window.localStorage.getItem(cacheKey) === '1') {
        return;
      }
    } catch {
      // Ignore storage failures
    }

    try {
      await this.fetchJson('/api/pwa-installs', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({installId, platform, source}),
      });
      try {
        window.localStorage.setItem(cacheKey, '1');
      } catch {
        // Ignore storage errors
      }
    } catch {
      // Non-fatal if offline; retries next visit
    }
  }

  subscribePwaInstalls(
    listener: (installs: PwaInstallRecord[]) => void,
    onError?: (error: Error) => void,
  ): UnsubscribeFn {
    let active = true;
    const load = async () => {
      if (!active) return;
      try {
        const data = await this.adminFetchJson<{
          installs?: Array<Record<string, unknown>>;
        }>('/api/admin/pwa-installs');
        if (!active) return;
        const items: PwaInstallRecord[] = (data.installs ?? []).map((d) => ({
          installId: typeof d.installId === 'string' ? d.installId : '',
          platform:
            d.platform === 'android-chrome' ||
            d.platform === 'ios-safari' ||
            d.platform === 'ios-other'
              ? d.platform
              : 'other',
          source:
            d.source === 'standalone-launch'
              ? 'standalone-launch'
              : 'appinstalled',
          createdAt:
            typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
          updatedAt:
            typeof d.updatedAt === 'number' ? d.updatedAt : Date.now(),
        }));
        listener(items);
      } catch (err) {
        if (active && onError) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };

    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load();
      }
    }, 8000);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }

  // 24-hour automatic clearing is permanently disabled.
  async purgeExpiredConversationsAllServers(): Promise<ServerCleanupReport> {
    return {
      ranAt: Date.now(),
      results: [],
      totalDeletedConversations: 0,
      totalDeletedMessages: 0,
    };
  }

  private readVideoGalleryCache(): VideoGalleryItem[] | null {
    if (
      this.videoGalleryMemoryCache &&
      Date.now() - this.videoGalleryMemoryCache.cachedAt <
        VIDEO_GALLERY_CACHE_TTL_MS
    ) {
      return this.videoGalleryMemoryCache.items;
    }
    try {
      const raw = window.localStorage.getItem(VIDEO_GALLERY_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        items?: VideoGalleryItem[];
        cachedAt?: number;
      };
      if (
        Array.isArray(parsed?.items) &&
        typeof parsed.cachedAt === 'number' &&
        Date.now() - parsed.cachedAt < VIDEO_GALLERY_CACHE_TTL_MS
      ) {
        this.videoGalleryMemoryCache = {
          items: parsed.items,
          cachedAt: parsed.cachedAt,
        };
        return parsed.items;
      }
    } catch {
      // Ignore malformed cache
    }
    return null;
  }

  private writeVideoGalleryCache(items: VideoGalleryItem[]): void {
    const cachedAt = Date.now();
    this.videoGalleryMemoryCache = {items, cachedAt};
    try {
      window.localStorage.setItem(
        VIDEO_GALLERY_CACHE_KEY,
        JSON.stringify({items: items.slice(0, 60), cachedAt}),
      );
    } catch {
      try {
        const compact = items.slice(0, 60).map((item) => ({
          ...item,
          thumbnailDataUrl: undefined,
        }));
        window.localStorage.setItem(
          VIDEO_GALLERY_CACHE_KEY,
          JSON.stringify({items: compact, cachedAt}),
        );
      } catch {
        // Ignore storage quota errors
      }
    }
  }

  async getVideoGallery(forceRefresh = false): Promise<{
    items: VideoGalleryItem[];
    rulesWarning: string | null;
  }> {
    if (!forceRefresh) {
      const cached = this.readVideoGalleryCache();
      if (cached) {
        return {items: cached, rulesWarning: null};
      }
    }

    const data = await this.adminFetchJson<{items?: VideoGalleryItem[]}>(
      '/api/admin/video-gallery',
    );
    const items = Array.isArray(data.items)
      ? [...data.items].sort((a, b) => b.updatedAt - a.updatedAt)
      : [];
    this.writeVideoGalleryCache(items);
    return {items, rulesWarning: null};
  }

  async saveVideoGalleryItem(
    input: Omit<VideoGalleryItem, 'createdAt' | 'updatedAt'>,
  ): Promise<{item: VideoGalleryItem; rulesWarning: string | null}> {
    const videoId = input.videoId.trim();
    if (!videoId) {
      throw new Error('Missing video identifier.');
    }

    const res = await this.adminFetchJson<{item: VideoGalleryItem}>(
      '/api/admin/video-gallery',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    const savedItem = res.item;
    const prev = this.readVideoGalleryCache() ?? [];
    const next = [
      savedItem,
      ...prev.filter((item) => item.videoId !== savedItem.videoId),
    ];
    this.writeVideoGalleryCache(next);
    return {item: savedItem, rulesWarning: null};
  }

  async renameVideoGalleryItem(videoId: string, title: string): Promise<void> {
    const safeId = videoId.trim();
    const nextTitle = title.trim().slice(0, 120);
    if (!safeId || !nextTitle) return;

    await this.adminFetchJson(
      `/api/admin/video-gallery/${encodeURIComponent(safeId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({title: nextTitle}),
      },
    );

    const prev = this.readVideoGalleryCache();
    if (prev) {
      const now = Date.now();
      this.writeVideoGalleryCache(
        prev.map((item) =>
          item.videoId === safeId
            ? {...item, title: nextTitle, updatedAt: now}
            : item,
        ),
      );
    }
  }

  async deleteVideoGalleryItem(videoId: string): Promise<void> {
    const safeId = videoId.trim();
    if (!safeId) return;

    await this.adminFetchJson(
      `/api/admin/video-gallery/${encodeURIComponent(safeId)}`,
      {method: 'DELETE'},
    );

    const prev = this.readVideoGalleryCache();
    if (prev) {
      this.writeVideoGalleryCache(
        prev.filter((item) => item.videoId !== safeId),
      );
    }

    try {
      await deleteVideoFromFirestore(safeId);
    } catch {
      // Gallery delete already unlinked media on server; ignore double-delete error
    }
  }

  async getHostingStorageStats(): Promise<HostingStorageStats> {
    return this.adminFetchJson<HostingStorageStats>('/api/admin/storage-stats');
  }

  async getAdminFcmStatus(): Promise<AdminFcmStatus> {
    return this.adminFetchJson<AdminFcmStatus>('/api/admin/fcm/status');
  }

  async getAdminApiKeys(): Promise<AdminApiKeysState> {
    return this.adminFetchJson<AdminApiKeysState>('/api/admin/api-keys');
  }

  async createAdminApiKey(label: string): Promise<CreatedAdminApiKey> {
    return this.adminFetchJson<CreatedAdminApiKey>('/api/admin/api-keys', {
      method: 'POST',
      body: JSON.stringify({label}),
    });
  }

  async revokeAdminApiKey(keyId: string): Promise<void> {
    await this.adminFetchJson(
      `/api/admin/api-keys/${encodeURIComponent(keyId)}`,
      {method: 'DELETE'},
    );
  }

  async updateAdminCorsOrigins(allowedOrigins: string[]): Promise<string[]> {
    const res = await this.adminFetchJson<{
      ok?: boolean;
      allowedOrigins?: string[];
    }>('/api/admin/cors-origins', {
      method: 'PUT',
      body: JSON.stringify({allowedOrigins}),
    });
    return Array.isArray(res.allowedOrigins)
      ? res.allowedOrigins
      : allowedOrigins;
  }

  async verifyAdminSession(): Promise<AdminSessionVerification> {
    return this.adminFetchJson<AdminSessionVerification>(
      '/api/admin/verify-session',
      {method: 'POST'},
    );
  }

  async updateAuthorizedAdminEmails(adminEmails: string[]): Promise<string[]> {
    const res = await this.adminFetchJson<{ok?: boolean; adminEmails?: string[]}>(
      '/api/admin/authorized-emails',
      {
        method: 'PUT',
        body: JSON.stringify({adminEmails}),
      },
    );
    return Array.isArray(res.adminEmails) ? res.adminEmails : adminEmails;
  }

  private defaultAndroidApkConfig(): AndroidApkConfig {
    return {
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
    };
  }

  private normalizeAndroidApkConfig(
    raw: Record<string, unknown> | null | undefined,
  ): AndroidApkConfig {
    if (!raw || typeof raw !== 'object') {
      return this.defaultAndroidApkConfig();
    }
    const available = Boolean(raw.available);
    const enabled = Boolean(raw.enabled);
    const fileId = typeof raw.fileId === 'string' ? raw.fileId : '';
    const fileName = typeof raw.fileName === 'string' ? raw.fileName : '';
    const appName = typeof raw.appName === 'string' ? raw.appName : '';
    const version = typeof raw.version === 'string' ? raw.version : '';
    const releaseNote = typeof raw.releaseNote === 'string' ? raw.releaseNote : '';
    const sizeBytes = typeof raw.sizeBytes === 'number' ? raw.sizeBytes : 0;
    const downloadCount =
      typeof raw.downloadCount === 'number' ? raw.downloadCount : 0;
    const uploadedAt = typeof raw.uploadedAt === 'number' ? raw.uploadedAt : 0;
    const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : 0;
    const downloadUrl =
      typeof raw.downloadUrl === 'string' ? raw.downloadUrl : '';

    return {
      available,
      enabled,
      fileId,
      fileName,
      appName,
      version,
      releaseNote,
      sizeBytes,
      downloadCount,
      uploadedAt,
      updatedAt,
      downloadUrl,
    };
  }

  private writeApkCache(info: AndroidApkConfig): void {
    try {
      window.localStorage.setItem(
        APK_CACHE_KEY,
        JSON.stringify({...info, _fetchedAt: Date.now()}),
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  private async refreshApkInfoFromHosting(): Promise<void> {
    if (this.apkRefreshInFlight) {
      return this.apkRefreshInFlight;
    }
    const task = (async () => {
      try {
        const info = await this.getPublicApkInfo();
        const nextSig = this.computeApkSignature(info);
        if (nextSig !== this.lastApkSignature) {
          this.lastApkSignature = nextSig;
          this.apkListeners.forEach((cb) => cb(info));
        }
      } catch {
        // Keep cached APK info if offline
      } finally {
        this.apkRefreshInFlight = null;
      }
    })();

    this.apkRefreshInFlight = task;
    return task;
  }

  async getPublicApkInfo(): Promise<AndroidApkConfig> {
    const raw = await this.fetchJson<Record<string, unknown>>('/api/apk/info');
    const normalized = this.normalizeAndroidApkConfig(raw);
    this.writeApkCache(normalized);
    return normalized;
  }

  subscribeAndroidApkInfo(
    listener: (info: AndroidApkConfig) => void,
  ): UnsubscribeFn {
    this.apkListeners.add(listener);

    try {
      const cachedRaw = window.localStorage.getItem(APK_CACHE_KEY);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as Record<string, unknown>;
        const normalized = this.normalizeAndroidApkConfig(parsed);
        if (!this.lastApkSignature) {
          this.lastApkSignature = this.computeApkSignature(normalized);
        }
        listener(normalized);
      } else {
        listener(this.defaultAndroidApkConfig());
      }
    } catch {
      listener(this.defaultAndroidApkConfig());
    }

    void this.refreshApkInfoFromHosting();
    this.startSettingsSyncIfNeeded();

    return () => {
      this.apkListeners.delete(listener);
      this.stopSettingsSyncIfIdle();
    };
  }

  async getAdminApkConfig(): Promise<AndroidApkConfig> {
    const raw = await this.adminFetchJson<Record<string, unknown>>(
      '/api/admin/apk',
    );
    const normalized = this.normalizeAndroidApkConfig(raw);
    this.lastApkSignature = this.computeApkSignature(normalized);
    this.writeApkCache(normalized);
    this.apkListeners.forEach((cb) => cb(normalized));
    return normalized;
  }

  async saveAdminApkConfig(input: {
    enabled: boolean;
    fileId: string;
    fileName: string;
    appName: string;
    version: string;
    releaseNote: string;
    sizeBytes: number;
  }): Promise<AndroidApkConfig> {
    const raw = await this.adminFetchJson<Record<string, unknown>>(
      '/api/admin/apk',
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
    const normalized = this.normalizeAndroidApkConfig(raw);
    this.lastApkSignature = this.computeApkSignature(normalized);
    this.writeApkCache(normalized);
    this.apkListeners.forEach((cb) => cb(normalized));
    return normalized;
  }

  async deleteAdminApk(): Promise<void> {
    await this.adminFetchJson('/api/admin/apk', {method: 'DELETE'});
    const empty = this.defaultAndroidApkConfig();
    this.lastApkSignature = this.computeApkSignature(empty);
    this.writeApkCache(empty);
    this.apkListeners.forEach((cb) => cb(empty));
  }
}

let activeService: MessagingService | null = null;

export function getMessagingService(): MessagingService {
  if (!activeService) {
    activeService = new HostingMessagingService();
  }
  return activeService;
}
