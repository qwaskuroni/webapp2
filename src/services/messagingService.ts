import {deleteApp, initializeApp} from 'firebase/app';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  getFirestore,
  increment,
  limit,
  limitToLast,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Firestore,
  type QuerySnapshot,
} from 'firebase/firestore';
import {
  OperationType,
  activeFirebaseConfig,
  db,
  handleFirestoreError,
} from '../config/firebase';
import type {
  BrandProfile,
  CallLogOutcome,
  CallLogType,
  ChatAttachment,
  ChatMessage,
  CodeApplicationStatus,
  ConversationSummary,
  CustomCustomerCall,
  MessageStatus,
  MessagingService,
  PwaInstallPlatform,
  PwaInstallRecord,
  PwaInstallSource,
  SendMessagePayload,
  SequenceKey,
  ServerCleanupReport,
  ServerCleanupResult,
  UnsubscribeFn,
  VideoGalleryItem,
  WelcomeCallConfig,
  WelcomeConfig,
  WelcomeMessageItem,
} from '../types/chat';
import {
  compressAppIconPngForFirestore,
  compressImageForFirestore,
  compressLogoForFirestore,
  deleteVideoFromFirestore,
  resolveFirestoreAudioUrl,
  resolveFirestoreVideoUrl,
  uploadAudioToFirestore,
  uploadVideoToFirestore,
} from './firebaseMedia';
import {
  loadCachedRegistry,
  type FirebaseConnectionProfile,
} from './firebaseConnections';
import {getAudioBlob, getMediaBlob} from './mediaStorage';
import {
  MESSAGE_RETENTION_MS,
  appendArchivedMessages,
  clearCustomerLocalHistory,
  enqueueOutboxMessage,
  getOrCreateBrowserSessionId,
  getOrCreatePwaInstallId,
  getRecordedSessionFirebaseConnections,
  getRecordedSessionProject,
  isExpiredTimestamp,
  loadArchivedMessages,
  loadCachedMessages,
  loadOutboxQueue,
  outboxItemsToChatMessages,
  pruneExpiredMessages,
  recordSessionFirebaseConnection,
  recoverIndexedDbSessionId,
  removeOutboxMessage,
  saveCachedMessages,
  setRecordedSessionProject,
  syncSessionFirebaseProject,
  type QueuedOutgoingMessage,
} from './browserChatStore';

const BRAND_CACHE_KEY = 'chat_brand_profile_v1';
const WELCOME_CALL_CACHE_KEY = 'chat_welcome_call_config_v1';
const WELCOME_CALL_USED_PREFIX = 'chat_welcome_call_used_v1_';
const PENDING_REPLIES_PREFIX = 'chat_pending_replies_v1_';
const PENDING_STAGE_PREFIX = 'chat_pending_stage_v1_';
const PWA_INSTALL_SYNCED_PREFIX = 'chat_pwa_install_synced_v1_';
const SEQUENCE_CACHE_PREFIX = 'chat_seq_cfg_v1_';
const ADMIN_SWEEP_TS_PREFIX = 'chat_admin_24h_sweep_v1_';
const CUSTOMER_MULTI_CLEANUP_PREFIX = 'chat_multi_cleanup_v1_';
const VIDEO_GALLERY_CACHE_PREFIX = 'chat_video_gallery_v1_';
const VIDEO_GALLERY_LOCAL_PREFIX = 'chat_video_gallery_local_v1_';

const SEQUENCE_CACHE_TTL_MS = 15 * 60 * 1000;
const VIDEO_GALLERY_CACHE_TTL_MS = 15 * 60 * 1000;
const SETTINGS_CACHE_TTL_MS = 5 * 60 * 1000;
const ADMIN_SWEEP_COOLDOWN_MS = 60 * 60 * 1000;
const CUSTOMER_MULTI_CLEANUP_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const STAGE_COMPLETED_FIELD_MAP: Partial<Record<SequenceKey, string>> = {
  welcome: 'welcomeSent',
  secondReply: 'secondReplySent',
  thirdReply: 'thirdReplySent',
  fourthReply: 'fourthReplySent',
  codePrompt: 'codePromptSent',
  postCodeReply: 'postCodeReplySent',
};

interface PendingReplyItem {
  id: string;
  msgId: string;
  key: SequenceKey;
  item: WelcomeMessageItem;
  messageKind?: 'standard' | 'codePrompt';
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
  const code = (error as {code?: unknown}).code;
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('failed to fetch')
  );
}

function toTimestampMs(val: unknown): number {
  if (val instanceof Timestamp) {
    return val.toMillis();
  }
  if (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as {toMillis?: unknown}).toMillis === 'function'
  ) {
    return (val as {toMillis: () => number}).toMillis();
  }
  return Date.now();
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

async function mapSnapshotToMessages(
  snap: QuerySnapshot<DocumentData>,
): Promise<ChatMessage[]> {
  const rawList = snap.docs.map((docSnap) => {
    const data = docSnap.data();
    return {id: docSnap.id, data};
  });

  return Promise.all(
    rawList.map(async ({id, data}) => {
      const sender =
        data.sender === 'customer' ? 'customer' : ('remote' as const);
      const status: MessageStatus =
        data.status === 'delivered' || data.status === 'seen'
          ? data.status
          : 'sent';

      let audio: ChatMessage['audio'] | undefined;
      if (typeof data.audioId === 'string' && data.audioId) {
        const mimeType =
          typeof data.audioMimeType === 'string'
            ? data.audioMimeType
            : 'audio/mpeg';
        const durationSec =
          typeof data.audioDurationSec === 'number'
            ? data.audioDurationSec
            : 1;
        let url = '';
        try {
          url = (await resolveFirestoreAudioUrl(data.audioId, mimeType)) ?? '';
        } catch {
          url = '';
        }
        audio = {
          url,
          mimeType,
          durationSec,
          storageId: data.audioId,
        };
      }

      let attachments: ChatAttachment[] | undefined;
      if (typeof data.imageDataUrl === 'string' && data.imageDataUrl) {
        attachments = [
          {
            id: `${id}_att`,
            kind: 'image',
            name:
              typeof data.attachmentName === 'string'
                ? data.attachmentName
                : 'image.jpg',
            mimeType: 'image/jpeg',
            size:
              typeof data.attachmentSize === 'number'
                ? data.attachmentSize
                : 0,
            url: data.imageDataUrl,
          },
        ];
      } else if (
        typeof data.attachmentName === 'string' &&
        data.attachmentName
      ) {
        attachments = [
          {
            id: `${id}_att`,
            kind: 'file',
            name: data.attachmentName,
            mimeType: 'application/octet-stream',
            size:
              typeof data.attachmentSize === 'number'
                ? data.attachmentSize
                : 0,
            url: '',
          },
        ];
      }

      const messageKind =
        data.messageKind === 'codePrompt'
          ? 'codePrompt'
          : data.messageKind === 'callLog'
            ? 'callLog'
            : 'standard';
      const callType: CallLogType | undefined =
        data.callType === 'video' || data.callType === 'audio'
          ? data.callType
          : undefined;
      const callOutcome: CallLogOutcome | undefined =
        data.callOutcome === 'completed' ||
        data.callOutcome === 'missed' ||
        data.callOutcome === 'cancelled'
          ? data.callOutcome
          : undefined;
      const callDurationSec =
        typeof data.callDurationSec === 'number'
          ? data.callDurationSec
          : undefined;

      return {
        id,
        text: typeof data.text === 'string' ? data.text : '',
        sender,
        timestamp: toTimestampMs(data.createdAt),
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

function parseConversationSummary(
  sessionId: string,
  d: DocumentData,
): ConversationSummary {
  const codeStatus: CodeApplicationStatus =
    d.codeStatus === 'pending' ||
    d.codeStatus === 'approved' ||
    d.codeStatus === 'rejected'
      ? d.codeStatus
      : 'none';

  return {
    sessionId,
    customerLabel:
      typeof d.customerLabel === 'string'
        ? d.customerLabel
        : `Customer ${sessionId.slice(-4)}`,
    lastMessageText:
      typeof d.lastMessageText === 'string' ? d.lastMessageText : '',
    lastSender:
      d.lastSender === 'remote' || d.lastSender === 'welcome'
        ? d.lastSender
        : 'customer',
    messageCount: typeof d.messageCount === 'number' ? d.messageCount : 0,
    unreadByAdmin: typeof d.unreadByAdmin === 'number' ? d.unreadByAdmin : 0,
    welcomeSent: Boolean(d.welcomeSent),
    secondReplySent: Boolean(d.secondReplySent),
    thirdReplySent: Boolean(d.thirdReplySent),
    fourthReplySent: Boolean(d.fourthReplySent),
    welcomeCallUsed: Boolean(d.welcomeCallUsed),
    codePromptSent: Boolean(d.codePromptSent),
    postCodeReplySent: Boolean(d.postCodeReplySent),
    submittedCode: typeof d.submittedCode === 'string' ? d.submittedCode : '',
    codeStatus,
    codeSubmittedAt: d.codeSubmittedAt
      ? toTimestampMs(d.codeSubmittedAt)
      : undefined,
    customCallVideoId:
      typeof d.customCallVideoId === 'string' ? d.customCallVideoId : '',
    customCallVideoFileName:
      typeof d.customCallVideoFileName === 'string'
        ? d.customCallVideoFileName
        : '',
    customCallVideoMimeType:
      typeof d.customCallVideoMimeType === 'string' && d.customCallVideoMimeType
        ? d.customCallVideoMimeType
        : 'video/mp4',
    customCallDurationMin:
      typeof d.customCallDurationMin === 'number' ? d.customCallDurationMin : 0,
    customCallUsed: Boolean(d.customCallUsed),
    customCallApprovedAt: d.customCallApprovedAt
      ? toTimestampMs(d.customCallApprovedAt)
      : undefined,
    lastCallType:
      d.lastCallType === 'video' || d.lastCallType === 'audio'
        ? d.lastCallType
        : undefined,
    lastCallDurationSec:
      typeof d.lastCallDurationSec === 'number'
        ? d.lastCallDurationSec
        : undefined,
    lastCallOutcome:
      d.lastCallOutcome === 'completed' ||
      d.lastCallOutcome === 'missed' ||
      d.lastCallOutcome === 'cancelled'
        ? d.lastCallOutcome
        : undefined,
    lastCallAt: d.lastCallAt ? toTimestampMs(d.lastCallAt) : undefined,
    updatedAt: toTimestampMs(d.updatedAt),
  };
}

class FirebaseMessagingService implements MessagingService {
  private sessionId = getOrCreateBrowserSessionId();
  private sequenceTimers: number[] = [];
  private sequenceEpoch = 0;
  private sequenceQueue: Promise<void> = Promise.resolve();
  private activeSequenceCount = 0;
  private isRemoteTyping = false;
  private typingListeners = new Set<(isTyping: boolean) => void>();
  private syncedMessages: ChatMessage[] = [];
  private customerListeners = new Set<(messages: ChatMessage[]) => void>();
  private brandListeners = new Set<(profile: BrandProfile) => void>();
  private welcomeCallListeners = new Set<(config: WelcomeCallConfig) => void>();
  private sequenceMemoryCache = new Map<
    string,
    {config: WelcomeConfig; cachedAt: number}
  >();
  private videoGalleryMemoryCache = new Map<
    string,
    {items: VideoGalleryItem[]; cachedAt: number}
  >();
  private latestConvData: Record<string, unknown> | null = null;
  private latestConvExists: boolean | null = null;
  private hasServerConvSnapshot = false;
  private expiryTimer: number | null = null;
  private isCleaningExpiredCustomer = false;
  private isFlushingOutbox = false;
  private isResumingPending = false;
  private resumeRetryTimer: number | null = null;
  private commitQueue: Promise<void> = Promise.resolve();
  private activeSequenceReservations = new Set<string>();

  private hasActiveOrPendingReply(sessionId: string): boolean {
    return (
      this.activeSequenceReservations.size > 0 ||
      this.activeSequenceCount > 0 ||
      loadPendingReplies(sessionId).length > 0 ||
      loadPendingStage(sessionId) !== null
    );
  }

  private runSerializedCommit<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.commitQueue.then(fn, fn);
    this.commitQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private scheduleNextExpiryCheck(messages: ChatMessage[]): void {
    if (this.expiryTimer !== null) {
      window.clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (messages.length === 0) return;

    let oldestTs = Infinity;
    for (const msg of messages) {
      if (Number.isFinite(msg.timestamp) && msg.timestamp > 0 && msg.timestamp < oldestTs) {
        oldestTs = msg.timestamp;
      }
    }
    if (!Number.isFinite(oldestTs)) return;

    const remainingMs = Math.max(250, oldestTs + MESSAGE_RETENTION_MS - Date.now());
    const clampedMs = Math.min(remainingMs, 2_147_000_000);
    this.expiryTimer = window.setTimeout(() => {
      this.expiryTimer = null;
      const {kept, expired} = pruneExpiredMessages(this.syncedMessages);
      if (expired.length > 0) {
        this.syncedMessages = kept;
        void saveCachedMessages(this.sessionId, kept);
        void this.emitCustomerMessages();
        void this.deleteExpiredMessagesForSession(
          this.sessionId,
          expired,
          kept.length === 0,
        );
      } else {
        this.scheduleNextExpiryCheck(kept);
      }
    }, clampedMs);
  }

  private async deleteCustomerVoiceAudioChunks(
    targetDb: Firestore,
    audioIds: string[],
  ): Promise<void> {
    for (const audioId of audioIds) {
      if (!audioId || !audioId.startsWith('voice_')) continue;
      try {
        const chunksSnap = await getDocs(
          query(collection(targetDb, `audioFiles/${audioId}/chunks`), limit(100)),
        );
        if (chunksSnap.empty) continue;
        const batch = writeBatch(targetDb);
        chunksSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      } catch {
        // Ignore if already deleted or rules disallow
      }
    }
  }

  private async cleanupExpiredSessionOnOtherServer(
    sessionId: string,
    profile: FirebaseConnectionProfile,
    cutoffMs: number,
  ): Promise<void> {
    const cooldownKey = `${CUSTOMER_MULTI_CLEANUP_PREFIX}${sessionId}_${profile.projectId}`;
    try {
      const lastRun = Number(window.localStorage.getItem(cooldownKey) || '0');
      if (lastRun > 0 && Date.now() - lastRun < CUSTOMER_MULTI_CLEANUP_COOLDOWN_MS) {
        return;
      }
    } catch {
      // Ignore storage read errors
    }

    const appName = `cust_cleanup_${profile.projectId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tempApp = initializeApp(
      {
        apiKey: profile.apiKey,
        authDomain: profile.authDomain,
        projectId: profile.projectId,
        storageBucket: profile.storageBucket || undefined,
        messagingSenderId: profile.messagingSenderId || undefined,
        appId: profile.appId,
        measurementId: profile.measurementId || undefined,
      },
      appName,
    );

    try {
      const dbId = profile.firestoreDatabaseId?.trim() || '(default)';
      const tempDb =
        dbId !== '(default)' ? getFirestore(tempApp, dbId) : getFirestore(tempApp);
      const cutoffTs = Timestamp.fromMillis(cutoffMs);
      const expiredSnap = await getDocs(
        query(
          collection(tempDb, `conversations/${sessionId}/messages`),
          where('createdAt', '<=', cutoffTs),
          limit(100),
        ),
      );
      const voiceIds: string[] = [];
      if (!expiredSnap.empty) {
        for (let i = 0; i < expiredSnap.docs.length; i += 400) {
          const batch = writeBatch(tempDb);
          const slice = expiredSnap.docs.slice(i, i + 400);
          slice.forEach((d) => {
            const audioId = d.data()?.audioId;
            if (typeof audioId === 'string' && audioId.startsWith('voice_')) {
              voiceIds.push(audioId);
            }
            batch.delete(d.ref);
          });
          await batch.commit().catch(() => {});
        }
        await this.deleteCustomerVoiceAudioChunks(tempDb, voiceIds);
      }

      const convRef = doc(tempDb, 'conversations', sessionId);
      const convSnap = await getDoc(convRef).catch(() => null);
      if (convSnap?.exists()) {
        const updatedAtMs = toTimestampMs(convSnap.data().updatedAt);
        if (isExpiredTimestamp(updatedAtMs)) {
          await writeBatch(tempDb).delete(convRef).commit().catch(() => {});
        }
      }

      try {
        window.localStorage.setItem(cooldownKey, String(Date.now()));
      } catch {
        // Ignore storage errors
      }
    } catch {
      // Non-fatal on standby servers
    } finally {
      await deleteApp(tempApp).catch(() => {});
    }
  }

  private async deleteExpiredMessagesForSession(
    sessionId: string,
    expiredMessages: ChatMessage[],
    deleteConversationIfExpired = false,
  ): Promise<void> {
    if (this.isCleaningExpiredCustomer) return;
    this.isCleaningExpiredCustomer = true;

    try {
      const voiceIds: string[] = [];
      for (let i = 0; i < expiredMessages.length; i += 400) {
        const slice = expiredMessages.slice(i, i + 400);
        const batch = writeBatch(db);
        slice.forEach((msg) => {
          if (msg.audio?.storageId?.startsWith('voice_')) {
            voiceIds.push(msg.audio.storageId);
          }
          batch.delete(doc(db, `conversations/${sessionId}/messages`, msg.id));
        });
        await batch.commit().catch(() => {});
      }

      if (voiceIds.length > 0) {
        await this.deleteCustomerVoiceAudioChunks(db, voiceIds);
      }

      if (deleteConversationIfExpired) {
        const convRef = doc(db, 'conversations', sessionId);
        const updatedAtMs = this.latestConvData?.updatedAt
          ? toTimestampMs(this.latestConvData.updatedAt)
          : 0;
        if (!updatedAtMs || isExpiredTimestamp(updatedAtMs)) {
          try {
            await writeBatch(db).delete(convRef).commit();
            this.latestConvData = null;
            this.latestConvExists = false;
          } catch {
            // Conversation may not be expired yet or rules may deny
          }
        }
        await clearCustomerLocalHistory(sessionId);
      }

      // Clean expired history for this session on any previously used Firebase servers
      const cutoffMs = Date.now() - MESSAGE_RETENTION_MS;
      const recorded = await getRecordedSessionFirebaseConnections(sessionId);
      const activeDbId = activeFirebaseConfig.firestoreDatabaseId || '(default)';
      const otherServers = recorded.filter(
        (p) =>
          p.projectId !== activeFirebaseConfig.projectId ||
          (p.firestoreDatabaseId || '(default)') !== activeDbId,
      );
      for (const srv of otherServers) {
        await this.cleanupExpiredSessionOnOtherServer(sessionId, srv, cutoffMs);
      }
    } finally {
      this.isCleaningExpiredCustomer = false;
    }
  }

  private async deleteExpiredConversationForSession(
    sessionId: string,
  ): Promise<void> {
    if (this.isCleaningExpiredCustomer) return;
    this.isCleaningExpiredCustomer = true;
    try {
      const cutoffTs = Timestamp.fromMillis(Date.now() - MESSAGE_RETENTION_MS);
      const msgsSnap = await getDocs(
        query(
          collection(db, `conversations/${sessionId}/messages`),
          where('createdAt', '<=', cutoffTs),
          limit(200),
        ),
      ).catch(() => null);

      const voiceIds: string[] = [];
      if (msgsSnap && !msgsSnap.empty) {
        const batch = writeBatch(db);
        msgsSnap.docs.forEach((d) => {
          const audioId = d.data()?.audioId;
          if (typeof audioId === 'string' && audioId.startsWith('voice_')) {
            voiceIds.push(audioId);
          }
          batch.delete(d.ref);
        });
        await batch.commit().catch(() => {});
      }
      if (voiceIds.length > 0) {
        await this.deleteCustomerVoiceAudioChunks(db, voiceIds);
      }

      const convRef = doc(db, 'conversations', sessionId);
      await writeBatch(db).delete(convRef).commit().catch(() => {});
      this.syncedMessages = [];
      this.latestConvData = null;
      this.latestConvExists = false;
      await clearCustomerLocalHistory(sessionId);
      await this.emitCustomerMessages();
    } finally {
      this.isCleaningExpiredCustomer = false;
    }
  }

  private async markStageCompleted(
    sessionId: string,
    key: SequenceKey,
  ): Promise<void> {
    const field = STAGE_COMPLETED_FIELD_MAP[key];
    if (!field) return;
    if (
      sessionId === this.sessionId &&
      this.latestConvData &&
      this.latestConvData[field] === true
    ) {
      return;
    }
    const convRef = doc(db, 'conversations', sessionId);
    try {
      if (sessionId === this.sessionId && this.latestConvExists === true) {
        await updateDoc(convRef, {
          [field]: true,
          updatedAt: serverTimestamp(),
        });
        if (this.latestConvData) {
          this.latestConvData = {...this.latestConvData, [field]: true};
        }
        return;
      }
      const snap = await getDoc(convRef);
      if (snap.exists() && snap.data()[field] !== true) {
        await updateDoc(convRef, {
          [field]: true,
          updatedAt: serverTimestamp(),
        });
      }
    } catch {
      // Non-fatal if offline or conversation already deleted
    }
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

  async getMessages(): Promise<ChatMessage[]> {
    const path = `conversations/${this.sessionId}/messages`;
    try {
      await syncSessionFirebaseProject(
        this.sessionId,
        activeFirebaseConfig.projectId,
      );
      const q = query(
        collection(db, path),
        orderBy('createdAt', 'asc'),
        limitToLast(150),
      );
      const snap = await getDocs(q);
      const mapped = await mapSnapshotToMessages(snap);
      const {kept, expired} = pruneExpiredMessages(mapped);
      if (expired.length > 0) {
        void this.deleteExpiredMessagesForSession(
          this.sessionId,
          expired,
          kept.length === 0,
        );
      }
      await saveCachedMessages(this.sessionId, kept);
      const [archived, queue] = await Promise.all([
        loadArchivedMessages(this.sessionId),
        loadOutboxQueue(this.sessionId),
      ]);
      const queuedMsgs = await outboxItemsToChatMessages(queue);
      const byId = new Map<string, ChatMessage>();
      for (const msg of archived) byId.set(msg.id, msg);
      for (const msg of kept) byId.set(msg.id, msg);
      for (const msg of queuedMsgs) byId.set(msg.id, msg);
      return Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp);
    } catch (error) {
      if (isNetworkUnavailableError(error)) {
        const [archived, cached, queue] = await Promise.all([
          loadArchivedMessages(this.sessionId),
          loadCachedMessages(this.sessionId),
          loadOutboxQueue(this.sessionId),
        ]);
        const queuedMsgs = await outboxItemsToChatMessages(queue);
        const byId = new Map<string, ChatMessage>();
        for (const msg of archived) byId.set(msg.id, msg);
        for (const msg of cached) byId.set(msg.id, msg);
        for (const msg of queuedMsgs) byId.set(msg.id, msg);
        return Array.from(byId.values()).sort(
          (a, b) => a.timestamp - b.timestamp,
        );
      }
      handleFirestoreError(error, OperationType.GET, path);
    }
  }

  subscribe(listener: (messages: ChatMessage[]) => void): UnsubscribeFn {
    this.customerListeners.add(listener);
    let active = true;
    let unsubSnapshot: UnsubscribeFn = () => {};

    let snapshotGen = 0;

    const handleOnline = () => {
      void this.flushOutbox();
      void this.resumePendingReplies();
    };
    window.addEventListener('online', handleOnline);

    void (async () => {
      // Check IndexedDB recovery if localStorage/cookie was cleared since last visit
      const cachedInitial = await loadCachedMessages(this.sessionId);
      if (cachedInitial.length === 0) {
        const recovered = await recoverIndexedDbSessionId();
        if (recovered && recovered !== this.sessionId) {
          this.sessionId = recovered;
        }
      }

      if (!active) return;

      // Preserve messages from any previous Firebase project in the persistent archive
      await syncSessionFirebaseProject(
        this.sessionId,
        activeFirebaseConfig.projectId,
      );
      if (!active) return;

      // Immediately hydrate browser-cached history + queued messages (even if offline)
      const hydrated = await loadCachedMessages(this.sessionId);
      if (!active) return;
      if (hydrated.length > 0 || this.syncedMessages.length === 0) {
        this.syncedMessages = hydrated;
      }
      this.scheduleNextExpiryCheck(this.syncedMessages);
      await this.emitCustomerMessages();

      const path = `conversations/${this.sessionId}/messages`;
      const q = query(
        collection(db, path),
        orderBy('createdAt', 'asc'),
        limitToLast(150),
      );

      unsubSnapshot = onSnapshot(
        q,
        (snap) => {
          const gen = ++snapshotGen;
          void mapSnapshotToMessages(snap).then(async (mapped) => {
            if (!active || gen !== snapshotGen) return;

            const {kept, expired} = pruneExpiredMessages(mapped);
            if (expired.length > 0 && !snap.metadata.fromCache) {
              void this.deleteExpiredMessagesForSession(
                this.sessionId,
                expired,
                kept.length === 0,
              );
            }

            if (kept.length > 0 || !snap.metadata.fromCache) {
              if (
                kept.length === 0 &&
                expired.length === 0 &&
                !snap.metadata.fromCache &&
                this.syncedMessages.length > 0
              ) {
                const recordedProject = await getRecordedSessionProject(
                  this.sessionId,
                );
                if (!recordedProject) {
                  try {
                    const convSnap = await getDoc(
                      doc(db, 'conversations', this.sessionId),
                    );
                    if (!convSnap.exists()) {
                      await appendArchivedMessages(
                        this.sessionId,
                        this.syncedMessages,
                      );
                    }
                  } catch {
                    await appendArchivedMessages(
                      this.sessionId,
                      this.syncedMessages,
                    );
                  }
                }
              }

              if (!snap.metadata.fromCache && kept.length > 0) {
                await setRecordedSessionProject(
                  this.sessionId,
                  activeFirebaseConfig.projectId,
                );
                void recordSessionFirebaseConnection(
                  this.sessionId,
                  activeFirebaseConfig,
                );
              }

              this.syncedMessages = kept;
              this.scheduleNextExpiryCheck(kept);
              await saveCachedMessages(this.sessionId, kept);
            }
            if (!active || gen !== snapshotGen) return;
            await this.emitCustomerMessages();
          });
        },
        (error) => {
          const code = (error as {code?: unknown})?.code;
          if (code === 'permission-denied') {
            handleFirestoreError(error, OperationType.GET, path);
          }
        },
      );

      if (navigator.onLine) {
        void this.flushOutbox();
        void this.resumePendingReplies();
      }
    })();

    return () => {
      active = false;
      this.customerListeners.delete(listener);
      window.removeEventListener('online', handleOnline);
      unsubSnapshot();
    };
  }

  subscribeConversationMessages(
    sessionId: string,
    listener: (messages: ChatMessage[]) => void,
  ): UnsubscribeFn {
    const path = `conversations/${sessionId}/messages`;
    const q = query(
      collection(db, path),
      orderBy('createdAt', 'asc'),
      limitToLast(200),
    );
    let active = true;
    let snapshotGen = 0;

    const unsub = onSnapshot(
      q,
      (snap) => {
        const gen = ++snapshotGen;
        void mapSnapshotToMessages(snap).then((mapped) => {
          if (!active || gen !== snapshotGen) return;
          const {kept, expired} = pruneExpiredMessages(mapped);
          if (expired.length > 0 && !snap.metadata.fromCache) {
            void this.deleteExpiredMessagesForSession(
              sessionId,
              expired,
              kept.length === 0,
            );
          }
          listener(kept);
        });
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, path);
      },
    );

    return () => {
      active = false;
      unsub();
    };
  }

  subscribeCustomerConversation(
    listener: (conversation: ConversationSummary | null) => void,
  ): UnsubscribeFn {
    let active = true;
    let unsubSnap: UnsubscribeFn = () => {};

    void (async () => {
      const cachedInitial = await loadCachedMessages(this.sessionId);
      if (cachedInitial.length === 0) {
        const recovered = await recoverIndexedDbSessionId();
        if (recovered && recovered !== this.sessionId) {
          this.sessionId = recovered;
        }
      }
      if (!active) return;

      const convRef = doc(db, 'conversations', this.sessionId);
      unsubSnap = onSnapshot(
        convRef,
        (snap) => {
          if (!active) return;
          if (!snap.metadata.fromCache) {
            this.hasServerConvSnapshot = true;
          }
          if (!snap.exists()) {
            this.latestConvExists = false;
            this.latestConvData = null;
            listener(null);
            return;
          }
          const rawData = snap.data();
          this.latestConvExists = true;
          this.latestConvData = rawData;

          const parsed = parseConversationSummary(snap.id, rawData);
          if (
            !snap.metadata.fromCache &&
            isExpiredTimestamp(parsed.updatedAt) &&
            !this.isCleaningExpiredCustomer
          ) {
            void this.deleteExpiredConversationForSession(this.sessionId);
            listener(null);
            return;
          }
          listener(parsed);
        },
        () => {
          // Keep current state when offline or unavailable
        },
      );
    })();

    return () => {
      active = false;
      unsubSnap();
    };
  }

  subscribeConversations(
    listener: (conversations: ConversationSummary[]) => void,
    onError?: (error: Error) => void,
  ): UnsubscribeFn {
    const path = 'conversations';
    const q = query(
      collection(db, path),
      orderBy('updatedAt', 'desc'),
      limit(100),
    );

    return onSnapshot(
      q,
      (snap) => {
        const items: ConversationSummary[] = snap.docs.map((docSnap) =>
          parseConversationSummary(docSnap.id, docSnap.data()),
        );
        listener(items);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrapped) {
          if (onError) {
            onError(
              wrapped instanceof Error ? wrapped : new Error(String(wrapped)),
            );
          } else {
            throw wrapped;
          }
        }
      },
    );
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
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    this.isFlushingOutbox = true;
    try {
      const queue = await loadOutboxQueue(this.sessionId);
      for (const item of queue) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) break;
        try {
          await this.commitPayloadToFirestore(item.payload);
          await removeOutboxMessage(this.sessionId, item.localId);
          await this.emitCustomerMessages();
        } catch (err) {
          if (isNetworkUnavailableError(err)) {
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

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return this.queueMessageOffline({text: trimmed, attachments, audio});
    }

    try {
      return await this.commitPayloadToFirestore({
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

  private async commitPayloadToFirestore(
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

    let compressedImage: string | undefined;
    let firstAtt: ChatAttachment | undefined;
    if (attachments && attachments.length > 0) {
      firstAtt = attachments[0];
      if (firstAtt.kind === 'image' && firstAtt.url) {
        compressedImage = await compressImageForFirestore(firstAtt.url);
      }
    }

    const convPath = `conversations/${this.sessionId}`;
    const messagesPath = `${convPath}/messages`;
    const convRef = doc(db, 'conversations', this.sessionId);
    const msgId = createSafeId('msg');
    const msgRef = doc(db, messagesPath, msgId);

    const previewText =
      trimmed ||
      (audio
        ? `Voice recording (${Math.max(1, Math.round(audio.durationSec))}s)`
        : firstAtt?.name || 'Attachment');

    let triggerKey: SequenceKey | null = null;
    let knownWelcomeSentForTrigger = false;

    await this.runSerializedCommit(async () => {
      try {
        let convExists = false;
        let existingData: Record<string, unknown> | undefined;

        if (this.hasServerConvSnapshot && this.latestConvExists !== null) {
          convExists = this.latestConvExists;
          existingData = this.latestConvData ?? undefined;
        } else {
          const convSnap = await getDoc(convRef);
          convExists = convSnap.exists();
          existingData = convExists ? convSnap.data() : undefined;
          this.latestConvExists = convExists;
          this.latestConvData = existingData ?? null;
        }

        const batch = writeBatch(db);
        const replyAlreadyInFlight = this.hasActiveOrPendingReply(
          this.sessionId,
        );

        if (!convExists || !existingData) {
          triggerKey = replyAlreadyInFlight ? null : 'welcome';
          knownWelcomeSentForTrigger = false;
          const initialConv = {
            sessionId: this.sessionId,
            customerLabel: `Customer ${this.sessionId.slice(-4).toUpperCase()}`,
            lastMessageText: previewText.slice(0, 500),
            lastSender: 'customer',
            messageCount: 1,
            unreadByAdmin: 1,
            welcomeSent: false,
            secondReplySent: false,
            thirdReplySent: false,
            fourthReplySent: false,
            welcomeCallUsed: false,
            codePromptSent: false,
            postCodeReplySent: false,
            codeStatus: 'none',
            customCallUsed: false,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          batch.set(convRef, initialConv);
          this.latestConvExists = true;
          this.latestConvData = initialConv;
        } else {
          const wasWelcomeSent = Boolean(existingData.welcomeSent);
          knownWelcomeSentForTrigger = wasWelcomeSent;
          const wasSecondSent = Boolean(existingData.secondReplySent);
          const wasThirdSent = Boolean(existingData.thirdReplySent);
          const wasFourthSent = Boolean(existingData.fourthReplySent);
          const wasCodePromptSent = Boolean(existingData.codePromptSent);
          const wasPostCodeReplySent = Boolean(
            existingData.postCodeReplySent,
          );
          const wasCustomCallUsed = Boolean(existingData.customCallUsed);
          const codeStatus =
            typeof existingData.codeStatus === 'string'
              ? existingData.codeStatus
              : 'none';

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
            Boolean(existingData.welcomeCallUsed) || localCallUsed;

          let welcomeCallEnabled = true;
          if (wasFourthSent && !welcomeCallCompleted) {
            try {
              const cachedCallRaw = window.localStorage.getItem(
                WELCOME_CALL_CACHE_KEY,
              );
              if (cachedCallRaw) {
                const parsed = JSON.parse(cachedCallRaw) as {
                  enabled?: boolean;
                };
                if (typeof parsed.enabled === 'boolean') {
                  welcomeCallEnabled = parsed.enabled;
                }
              } else {
                const callSnap = await getDoc(
                  doc(db, 'settings', 'welcomeCall'),
                );
                if (
                  callSnap.exists() &&
                  typeof callSnap.data().enabled === 'boolean'
                ) {
                  welcomeCallEnabled = callSnap.data().enabled;
                }
              }
            } catch {
              welcomeCallEnabled = true;
            }
          }

          const welcomeStageDone =
            wasFourthSent && (welcomeCallCompleted || !welcomeCallEnabled);

          if (!replyAlreadyInFlight) {
            if (!wasWelcomeSent) {
              triggerKey = 'welcome';
            } else if (!wasSecondSent) {
              triggerKey = 'secondReply';
            } else if (!wasThirdSent) {
              triggerKey = 'thirdReply';
            } else if (!wasFourthSent) {
              triggerKey = 'fourthReply';
            } else if (welcomeStageDone && !wasCodePromptSent) {
              triggerKey = 'codePrompt';
            } else if (
              codeStatus === 'approved' &&
              !wasCustomCallUsed &&
              !wasPostCodeReplySent
            ) {
              triggerKey = 'postCodeReply';
            }
          }

          const convUpdate: Record<string, unknown> = {
            lastMessageText: previewText.slice(0, 500),
            lastSender: 'customer',
            messageCount: increment(1),
            unreadByAdmin: increment(1),
            updatedAt: serverTimestamp(),
          };
          if (welcomeCallCompleted && !existingData.welcomeCallUsed) {
            convUpdate.welcomeCallUsed = true;
          }
          batch.update(convRef, convUpdate);
        }

        const msgPayload: Record<string, unknown> = {
          sender: 'customer',
          text: trimmed,
          status: 'sent',
          createdAt: serverTimestamp(),
        };

        if (uploadedAudioId && audio) {
          msgPayload.audioId = uploadedAudioId;
          msgPayload.audioMimeType = audio.mimeType.slice(0, 100);
          msgPayload.audioDurationSec = Math.max(
            0,
            Math.min(3600, Math.round(audio.durationSec)),
          );
        }

        if (firstAtt) {
          msgPayload.attachmentName = firstAtt.name.slice(0, 200);
          msgPayload.attachmentKind = firstAtt.kind;
          msgPayload.attachmentSize = Math.max(0, firstAtt.size);
          if (compressedImage) {
            msgPayload.imageDataUrl = compressedImage;
          }
        }

        batch.set(msgRef, msgPayload);
        await batch.commit();
        void setRecordedSessionProject(
          this.sessionId,
          activeFirebaseConfig.projectId,
        );
        void recordSessionFirebaseConnection(
          this.sessionId,
          activeFirebaseConfig,
        );

        if (triggerKey) {
          savePendingStage(this.sessionId, triggerKey);
          const reservationId = createSafeId('seqres');
          this.activeSequenceReservations.add(reservationId);
          void this.triggerSequence(
            this.sessionId,
            triggerKey,
            reservationId,
            knownWelcomeSentForTrigger,
          );
        } else if (
          (loadPendingReplies(this.sessionId).length > 0 ||
            loadPendingStage(this.sessionId) !== null) &&
          !this.isResumingPending &&
          this.activeSequenceCount === 0
        ) {
          void this.resumePendingReplies();
        }
      } catch (error) {
        if (isNetworkUnavailableError(error)) {
          throw error;
        }
        handleFirestoreError(error, OperationType.WRITE, messagesPath);
      }
    });

    // Customer message status lifecycle: ✓ -> ✓✓ -> ○
    window.setTimeout(() => {
      void updateDoc(msgRef, {status: 'delivered'}).catch(() => {});
    }, 550);

    window.setTimeout(() => {
      void updateDoc(msgRef, {status: 'seen'}).catch(() => {});
    }, 1450);

    return {
      id: msgId,
      text: trimmed,
      sender: 'customer',
      timestamp: Date.now(),
      status: 'sent',
      attachments,
      audio,
    };
  }

  private async ensureConversationDoc(): Promise<void> {
    if (this.latestConvExists === true && this.latestConvData) {
      return;
    }
    const convPath = `conversations/${this.sessionId}`;
    const convRef = doc(db, 'conversations', this.sessionId);
    try {
      const convSnap = await getDoc(convRef);
      if (!convSnap.exists()) {
        const initialConv = {
          sessionId: this.sessionId,
          customerLabel: `Customer ${this.sessionId.slice(-4).toUpperCase()}`,
          lastMessageText: '',
          lastSender: 'customer',
          messageCount: 0,
          unreadByAdmin: 0,
          welcomeSent: false,
          secondReplySent: false,
          thirdReplySent: false,
          fourthReplySent: false,
          welcomeCallUsed: false,
          codePromptSent: false,
          postCodeReplySent: false,
          codeStatus: 'none',
          customCallUsed: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        await setDoc(convRef, initialConv);
        this.latestConvExists = true;
        this.latestConvData = initialConv;
        void recordSessionFirebaseConnection(
          this.sessionId,
          activeFirebaseConfig,
        );
      } else {
        this.latestConvExists = true;
        this.latestConvData = convSnap.data();
      }
    } catch (error) {
      if (!isNetworkUnavailableError(error)) {
        handleFirestoreError(error, OperationType.WRITE, convPath);
      }
    }
  }

  private async sendSingleSequenceItem(
    sessionId: string,
    key: SequenceKey,
    item: WelcomeMessageItem,
    messageKind?: 'standard' | 'codePrompt',
    explicitMsgId?: string,
    checkExistingBeforeWrite = false,
    markStageComplete = false,
  ): Promise<void> {
    const convRef = doc(db, 'conversations', sessionId);
    const messagesPath = `conversations/${sessionId}/messages`;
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
    const msgId = explicitMsgId || createSafeId(idPrefixMap[key]);
    const msgRef = doc(db, messagesPath, msgId);
    const stageField = markStageComplete
      ? STAGE_COMPLETED_FIELD_MAP[key]
      : undefined;

    try {
      if (checkExistingBeforeWrite) {
        const existingMsg = await getDoc(msgRef);
        if (existingMsg.exists()) {
          if (markStageComplete) {
            await this.markStageCompleted(sessionId, key);
          }
          return;
        }
      }

      if (sessionId !== this.sessionId || this.latestConvExists !== true) {
        const convSnap = await getDoc(convRef);
        if (!convSnap.exists()) {
          if (sessionId === this.sessionId) {
            await this.ensureConversationDoc();
          } else {
            return;
          }
        } else if (sessionId === this.sessionId) {
          this.latestConvExists = true;
          this.latestConvData = convSnap.data();
        }
      }

      const batch = writeBatch(db);
      if (item.type === 'audio' && item.audio) {
        const audioDoc: Record<string, unknown> = {
          sender: 'welcome',
          text: '',
          status: 'sent',
          audioId: item.audio.storageId,
          audioMimeType: item.audio.mimeType.slice(0, 100),
          audioDurationSec: Math.max(
            0,
            Math.min(3600, Math.round(item.audio.durationSec)),
          ),
          createdAt: serverTimestamp(),
        };
        if (messageKind === 'codePrompt') {
          audioDoc.messageKind = 'codePrompt';
        }
        batch.set(msgRef, audioDoc);
        const convUpdate: Record<string, unknown> = {
          lastMessageText: `Voice message (${Math.max(1, Math.round(item.audio.durationSec))}s)`,
          lastSender: 'welcome',
          messageCount: increment(1),
          updatedAt: serverTimestamp(),
        };
        if (stageField) {
          convUpdate[stageField] = true;
        }
        batch.update(convRef, convUpdate);
      } else {
        const replyText = item.text.trim().slice(0, 4000);
        const textDoc: Record<string, unknown> = {
          sender: 'welcome',
          text: replyText,
          status: 'sent',
          createdAt: serverTimestamp(),
        };
        if (messageKind === 'codePrompt') {
          textDoc.messageKind = 'codePrompt';
        }
        batch.set(msgRef, textDoc);
        const convUpdate: Record<string, unknown> = {
          lastMessageText: replyText.slice(0, 500),
          lastSender: 'welcome',
          messageCount: increment(1),
          updatedAt: serverTimestamp(),
        };
        if (stageField) {
          convUpdate[stageField] = true;
        }
        batch.update(convRef, convUpdate);
      }
      await batch.commit();
      if (sessionId === this.sessionId && stageField && this.latestConvData) {
        this.latestConvData = {...this.latestConvData, [stageField]: true};
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, messagesPath);
    }
  }

  private schedulePendingResume(delayMs = 4000): void {
    if (this.resumeRetryTimer !== null) return;
    this.resumeRetryTimer = window.setTimeout(() => {
      this.resumeRetryTimer = null;
      void this.resumePendingReplies();
    }, delayMs);
  }

  private async resumePendingReplies(): Promise<void> {
    if (this.isResumingPending) return;
    const sessionId = this.sessionId;
    const pending = loadPendingReplies(sessionId);
    let pendingStage = loadPendingStage(sessionId);

    if (
      pending.length === 0 &&
      !pendingStage &&
      this.latestConvData &&
      Number(this.latestConvData.messageCount) > 0 &&
      this.latestConvData.welcomeSent !== true &&
      !this.latestConvData.lastCallAt
    ) {
      pendingStage = 'welcome';
      savePendingStage(sessionId, 'welcome');
    }

    if (pending.length === 0 && !pendingStage) return;

    this.isResumingPending = true;
    const epoch = this.sequenceEpoch;
    const reservationId = createSafeId('seqres');
    this.activeSequenceReservations.add(reservationId);
    this.activeSequenceCount += 1;

    let stageToTriggerAfter: SequenceKey | null = null;

    const task = this.sequenceQueue.then(async () => {
      try {
        while (this.sequenceEpoch === epoch) {
          const rawQueue = loadPendingReplies(sessionId);
          if (rawQueue.length === 0) break;
          if (typeof navigator !== 'undefined' && !navigator.onLine) break;

          // Always finish any remaining 'welcome' items before any other stage
          const welcomeIdx = rawQueue.findIndex((x) => x.key === 'welcome');
          const entry = welcomeIdx >= 0 ? rawQueue[welcomeIdx] : rawQueue[0];
          const remainingWithoutEntry = rawQueue.filter(
            (x) => x.id !== entry.id,
          );
          const isFinalItemForKey = !remainingWithoutEntry.some(
            (x) => x.key === entry.key,
          );

          this.setRemoteTyping(true);
          const delayMs = entry.item.type === 'audio' ? 5000 : 2000;
          const shouldContinue = await this.waitWithEpoch(delayMs, epoch);
          if (!shouldContinue) break;

          await this.sendSingleSequenceItem(
            sessionId,
            entry.key,
            entry.item,
            entry.messageKind,
            entry.msgId,
            true,
            isFinalItemForKey,
          );

          const after = loadPendingReplies(sessionId).filter(
            (x) => x.id !== entry.id,
          );
          savePendingReplies(sessionId, after);
        }

        if (
          this.sequenceEpoch === epoch &&
          loadPendingReplies(sessionId).length === 0
        ) {
          const stage = loadPendingStage(sessionId);
          if (stage) {
            stageToTriggerAfter = stage;
          }
        }
      } catch {
        if (
          this.sequenceEpoch === epoch &&
          (loadPendingReplies(sessionId).length > 0 ||
            loadPendingStage(sessionId) !== null) &&
          (typeof navigator === 'undefined' || navigator.onLine)
        ) {
          this.schedulePendingResume(4000);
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

    if (stageToTriggerAfter && this.sequenceEpoch === epoch) {
      await this.triggerSequence(sessionId, stageToTriggerAfter);
    }
  }

  private async triggerSequence(
    sessionId: string,
    key: SequenceKey,
    existingReservationId?: string,
    knownWelcomeSent?: boolean,
  ): Promise<void> {
    const epoch = this.sequenceEpoch;
    const reservationId = existingReservationId || createSafeId('seqres');
    this.activeSequenceReservations.add(reservationId);
    this.activeSequenceCount += 1;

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

    const task = this.sequenceQueue.then(async () => {
      let effectiveKey: SequenceKey = key;
      try {
        if (this.sequenceEpoch !== epoch) return;

        // Mandatory 1st welcome guard: never allow 2nd/3rd/4th/code follow-ups before welcome completes
        const requiresWelcomeFirst =
          effectiveKey === 'secondReply' ||
          effectiveKey === 'thirdReply' ||
          effectiveKey === 'fourthReply' ||
          effectiveKey === 'codePrompt' ||
          effectiveKey === 'postCodeReply';
        if (requiresWelcomeFirst) {
          if (knownWelcomeSent === false) {
            effectiveKey = 'welcome';
          } else if (
            knownWelcomeSent === undefined &&
            sessionId === this.sessionId &&
            this.latestConvData
          ) {
            if (this.latestConvData.welcomeSent !== true) {
              effectiveKey = 'welcome';
            }
          } else if (knownWelcomeSent === undefined) {
            try {
              const convSnap = await getDoc(
                doc(db, 'conversations', sessionId),
              );
              if (convSnap.exists() && convSnap.data().welcomeSent !== true) {
                effectiveKey = 'welcome';
              }
            } catch {
              // Proceed if check unavailable
            }
          }
        }

        const config = await this.getSequenceConfig(effectiveKey, false);
        if (this.sequenceEpoch !== epoch) return;

        if (!config.enabled) {
          await this.markStageCompleted(sessionId, effectiveKey);
          savePendingStage(sessionId, null);
          return;
        }

        let itemsToSend = config.messages.filter((item) =>
          item.type === 'audio'
            ? Boolean(item.audio?.storageId)
            : item.text.trim().length > 0,
        );

        if (effectiveKey === 'codePrompt' && itemsToSend.length === 0) {
          itemsToSend = [
            {
              id: 'default_code_prompt',
              type: 'text',
              text: 'Please enter your code number below and tap Apply.',
            },
          ];
        }

        if (itemsToSend.length === 0) {
          await this.markStageCompleted(sessionId, effectiveKey);
          savePendingStage(sessionId, null);
          return;
        }

        if (effectiveKey === 'afterCall' || effectiveKey === 'repeatCall') {
          await this.ensureConversationDoc();
          if (this.sequenceEpoch !== epoch) return;
        }

        const newEntries: PendingReplyItem[] = itemsToSend.map((item, i) => {
          const isLastItem = i === itemsToSend.length - 1;
          const messageKind =
            effectiveKey === 'codePrompt' && isLastItem
              ? 'codePrompt'
              : undefined;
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
            msgId: createSafeId(idPrefixMap[effectiveKey]),
            key: effectiveKey,
            item: {
              id: item.id,
              type: item.type,
              text: item.text,
              audio: sanitizedAudio,
            },
            messageKind,
          };
        });

        const mergedPending = [...loadPendingReplies(sessionId), ...newEntries];
        savePendingReplies(sessionId, mergedPending);
        savePendingStage(sessionId, null);

        for (let i = 0; i < newEntries.length; i++) {
          if (this.sequenceEpoch !== epoch) break;
          const entry = newEntries[i];
          const isFinalItem = i === newEntries.length - 1;

          this.setRemoteTyping(true);
          const delayMs = entry.item.type === 'audio' ? 5000 : 2000;
          const shouldContinue = await this.waitWithEpoch(delayMs, epoch);
          if (!shouldContinue) break;

          await this.sendSingleSequenceItem(
            sessionId,
            entry.key,
            entry.item,
            entry.messageKind,
            entry.msgId,
            false,
            isFinalItem,
          );

          const remaining = loadPendingReplies(sessionId).filter(
            (x) => x.id !== entry.id,
          );
          savePendingReplies(sessionId, remaining);
        }
      } catch {
        if (
          this.sequenceEpoch === epoch &&
          (loadPendingReplies(sessionId).length > 0 ||
            loadPendingStage(sessionId) !== null) &&
          (typeof navigator === 'undefined' || navigator.onLine)
        ) {
          this.schedulePendingResume(3000);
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

    const convRef = doc(db, 'conversations', sessionId);
    const messagesPath = `conversations/${sessionId}/messages`;
    const msgRef = doc(db, messagesPath, createSafeId('adm'));

    try {
      const convSnap = await getDoc(convRef);
      const prevCount =
        convSnap.exists() && typeof convSnap.data().messageCount === 'number'
          ? convSnap.data().messageCount
          : 0;

      const batch = writeBatch(db);
      batch.set(msgRef, {
        sender: 'remote',
        text: trimmed,
        status: 'sent',
        createdAt: serverTimestamp(),
      });
      if (convSnap.exists()) {
        batch.update(convRef, {
          lastMessageText: trimmed.slice(0, 500),
          lastSender: 'remote',
          messageCount: prevCount + 1,
          unreadByAdmin: 0,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, messagesPath);
    }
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

    const existingChunks = await getDocs(
      query(collection(db, `audioFiles/${storageId}/chunks`), limit(1)),
    );
    if (existingChunks.empty) {
      const blob = await getAudioBlob(storageId);
      if (!blob) {
        throw new Error('Audio data is not available locally.');
      }
      await uploadAudioToFirestore(storageId, blob, mimeType);
    }

    const convRef = doc(db, 'conversations', sessionId);
    const messagesPath = `conversations/${sessionId}/messages`;
    const msgRef = doc(db, messagesPath, createSafeId('admaud'));
    const previewText = `Voice message (${durationSec}s)`;

    try {
      const convSnap = await getDoc(convRef);
      const batch = writeBatch(db);
      batch.set(msgRef, {
        sender: 'remote',
        text: '',
        status: 'sent',
        audioId: storageId,
        audioMimeType: mimeType,
        audioDurationSec: durationSec,
        createdAt: serverTimestamp(),
      });
      if (convSnap.exists()) {
        batch.update(convRef, {
          lastMessageText: previewText.slice(0, 500),
          lastSender: 'remote',
          messageCount: increment(1),
          unreadByAdmin: 0,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, messagesPath);
    }
  }

  async markConversationRead(sessionId: string): Promise<void> {
    const convPath = `conversations/${sessionId}`;
    try {
      const convRef = doc(db, 'conversations', sessionId);
      const snap = await getDoc(convRef);
      if (snap.exists() && snap.data().unreadByAdmin !== 0) {
        await updateDoc(convRef, {
          unreadByAdmin: 0,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, convPath);
    }
  }

  async clearConversation(sessionId: string): Promise<void> {
    if (sessionId === this.sessionId) {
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
      this.latestConvData = null;
      this.latestConvExists = false;
    }
    await clearCustomerLocalHistory(sessionId);

    const messagesPath = `conversations/${sessionId}/messages`;
    try {
      const snap = await getDocs(query(collection(db, messagesPath), limit(300)));
      const voiceIds: string[] = [];
      for (let i = 0; i < snap.docs.length; i += 400) {
        const batch = writeBatch(db);
        const slice = snap.docs.slice(i, i + 400);
        slice.forEach((d) => {
          const audioId = d.data()?.audioId;
          if (typeof audioId === 'string' && audioId.startsWith('voice_')) {
            voiceIds.push(audioId);
          }
          batch.delete(d.ref);
        });
        if (i + 400 >= snap.docs.length) {
          batch.delete(doc(db, 'conversations', sessionId));
        }
        await batch.commit();
      }
      if (snap.empty) {
        const batch = writeBatch(db);
        batch.delete(doc(db, 'conversations', sessionId));
        await batch.commit();
      }
      if (voiceIds.length > 0) {
        await this.deleteCustomerVoiceAudioChunks(db, voiceIds);
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, messagesPath);
    }
  }

  private getSequenceCacheKey(key: SequenceKey): string {
    return `${SEQUENCE_CACHE_PREFIX}${activeFirebaseConfig.projectId}_${key}`;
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

    const settingsPath = `settings/${key}`;
    const itemsPath = `settings/${key}/items`;
    try {
      const settingsRef = doc(db, 'settings', key);
      const itemsQuery = query(collection(db, itemsPath), orderBy('order', 'asc'));

      let settingsSnap;
      let itemsSnap;
      if (forceRefresh) {
        try {
          settingsSnap = await getDocFromServer(settingsRef);
          itemsSnap = await getDocsFromServer(itemsQuery);
        } catch (serverErr) {
          if (!isNetworkUnavailableError(serverErr)) {
            throw serverErr;
          }
          settingsSnap = await getDoc(settingsRef);
          itemsSnap = await getDocs(itemsQuery);
        }
      } else {
        settingsSnap = await getDoc(settingsRef);
        itemsSnap = await getDocs(itemsQuery);
      }

      const enabled =
        settingsSnap.exists() && typeof settingsSnap.data().enabled === 'boolean'
          ? settingsSnap.data().enabled
          : true;

      const rawMessages: WelcomeMessageItem[] = itemsSnap.docs.map((itemDoc) => {
        const d = itemDoc.data();
        const type = d.type === 'audio' ? 'audio' : 'text';
        const text = typeof d.text === 'string' ? d.text : '';
        let audio: WelcomeMessageItem['audio'];

        if (type === 'audio' && typeof d.audioId === 'string' && d.audioId) {
          const mimeType =
            typeof d.mimeType === 'string' ? d.mimeType : 'audio/mpeg';
          audio = {
            storageId: d.audioId,
            fileName:
              typeof d.fileName === 'string' ? d.fileName : 'Audio recording',
            mimeType,
            durationSec:
              typeof d.durationSec === 'number' ? d.durationSec : 1,
          };
        }

        return {
          id: itemDoc.id,
          type,
          text,
          audio,
        };
      });

      const baseConfig: WelcomeConfig = {enabled, messages: rawMessages};
      this.writeSequenceCache(key, baseConfig);
      return this.hydrateSequenceAudioUrls(baseConfig, resolveAudioUrls);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, settingsPath);
    }
  }

  async saveSequenceConfig(
    key: SequenceKey,
    config: WelcomeConfig,
  ): Promise<WelcomeConfig> {
    const settingsPath = `settings/${key}`;
    const itemsPath = `settings/${key}/items`;

    try {
      for (const item of config.messages) {
        if (item.type === 'audio' && item.audio?.storageId) {
          const existingChunks = await getDocs(
            query(
              collection(db, `audioFiles/${item.audio.storageId}/chunks`),
              limit(1),
            ),
          );
          if (existingChunks.empty) {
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

      const existingItems = await getDocs(collection(db, itemsPath));
      const nextIds = new Set(config.messages.map((m) => m.id));
      const batch = writeBatch(db);

      batch.set(doc(db, 'settings', key), {
        enabled: config.enabled,
        updatedAt: serverTimestamp(),
      });

      existingItems.docs.forEach((d) => {
        if (!nextIds.has(d.id)) {
          batch.delete(d.ref);
        }
      });

      config.messages.forEach((item, index) => {
        const itemRef = doc(db, itemsPath, item.id);
        const payload: Record<string, unknown> = {
          order: index,
          type: item.type,
          text: item.text.slice(0, 4000),
          updatedAt: serverTimestamp(),
        };
        if (item.type === 'audio' && item.audio) {
          payload.audioId = item.audio.storageId;
          payload.fileName = item.audio.fileName.slice(0, 200);
          payload.mimeType = item.audio.mimeType.slice(0, 100);
          payload.durationSec = Math.max(
            0,
            Math.min(3600, Math.round(item.audio.durationSec)),
          );
        }
        batch.set(itemRef, payload);
      });

      await batch.commit();
      this.writeSequenceCache(key, config);
      return this.hydrateSequenceAudioUrls(config, true);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, settingsPath);
    }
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

  private parseWelcomeCallDoc(data: DocumentData | undefined): WelcomeCallConfig {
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

    return {
      enabled,
      videoId,
      videoFileName,
      videoMimeType,
      videoDurationSec,
      callDurationSec,
      ringDurationSec,
    };
  }

  async getWelcomeCallConfig(): Promise<WelcomeCallConfig> {
    const path = 'settings/welcomeCall';
    try {
      const snap = await getDoc(doc(db, 'settings', 'welcomeCall'));
      const parsed = this.parseWelcomeCallDoc(
        snap.exists() ? snap.data() : undefined,
      );
      if (parsed.videoId) {
        try {
          parsed.videoUrl =
            (await resolveFirestoreVideoUrl(
              parsed.videoId,
              parsed.videoMimeType,
            )) ?? undefined;
        } catch {
          parsed.videoUrl = undefined;
        }
      }
      return parsed;
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, path);
    }
  }

  async saveWelcomeCallConfig(
    config: WelcomeCallConfig,
  ): Promise<WelcomeCallConfig> {
    const path = 'settings/welcomeCall';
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

    try {
      if (videoId) {
        const existingChunks = await getDocs(
          query(collection(db, `videoFiles/${videoId}/chunks`), limit(1)),
        );
        if (existingChunks.empty) {
          const blob = await getMediaBlob(videoId);
          if (blob) {
            await uploadVideoToFirestore(videoId, blob, videoMimeType);
          }
        }
      }

      await setDoc(doc(db, 'settings', 'welcomeCall'), {
        enabled: Boolean(config.enabled),
        videoId,
        videoFileName,
        videoMimeType,
        videoDurationSec,
        callDurationSec,
        ringDurationSec,
        updatedAt: serverTimestamp(),
      });

      const savedBase: WelcomeCallConfig = {
        enabled: Boolean(config.enabled),
        videoId,
        videoFileName,
        videoMimeType,
        videoDurationSec,
        callDurationSec,
        ringDurationSec,
      };
      try {
        window.localStorage.setItem(
          WELCOME_CALL_CACHE_KEY,
          JSON.stringify({...savedBase, _fetchedAt: Date.now()}),
        );
      } catch {
        // Ignore storage quota errors
      }
      const videoUrl = videoId
        ? ((await resolveFirestoreVideoUrl(videoId, videoMimeType).catch(
            () => undefined,
          )) ?? undefined)
        : undefined;
      const saved: WelcomeCallConfig = {...savedBase, videoUrl};
      this.welcomeCallListeners.forEach((cb) => cb(saved));
      return saved;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  subscribeWelcomeCallConfig(
    listener: (config: WelcomeCallConfig) => void,
  ): UnsubscribeFn {
    this.welcomeCallListeners.add(listener);
    let active = true;
    let isCacheFresh = false;

    try {
      const cachedRaw = window.localStorage.getItem(WELCOME_CALL_CACHE_KEY);
      if (cachedRaw) {
        const rawObj = JSON.parse(cachedRaw) as DocumentData & {
          _fetchedAt?: number;
        };
        const parsed = this.parseWelcomeCallDoc(rawObj);
        isCacheFresh =
          typeof rawObj._fetchedAt === 'number' &&
          Date.now() - rawObj._fetchedAt < SETTINGS_CACHE_TTL_MS;
        listener(parsed);
        if (parsed.videoId) {
          void resolveFirestoreVideoUrl(parsed.videoId, parsed.videoMimeType)
            .then((url) => {
              if (active && url) {
                listener({...parsed, videoUrl: url});
              }
            })
            .catch(() => {});
        }
      }
    } catch {
      // Ignore malformed cache
    }

    if (!isCacheFresh) {
      void getDoc(doc(db, 'settings', 'welcomeCall'))
        .then((snap) => {
          if (!active) return;
          const parsed = this.parseWelcomeCallDoc(
            snap.exists() ? snap.data() : undefined,
          );
          try {
            window.localStorage.setItem(
              WELCOME_CALL_CACHE_KEY,
              JSON.stringify({...parsed, _fetchedAt: Date.now()}),
            );
          } catch {
            // Ignore storage quota errors
          }
          this.welcomeCallListeners.forEach((cb) => cb(parsed));
          if (parsed.videoId) {
            void resolveFirestoreVideoUrl(parsed.videoId, parsed.videoMimeType)
              .then((url) => {
                if (active && url) {
                  this.welcomeCallListeners.forEach((cb) =>
                    cb({...parsed, videoUrl: url}),
                  );
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {
          // Keep cached or default welcome call config if offline
        });
    }

    return () => {
      active = false;
      this.welcomeCallListeners.delete(listener);
    };
  }

  async hasCompletedFourReplies(): Promise<boolean> {
    if (this.latestConvData) {
      return Boolean(
        this.latestConvData.welcomeSent &&
          this.latestConvData.secondReplySent &&
          this.latestConvData.thirdReplySent &&
          this.latestConvData.fourthReplySent,
      );
    }
    const convRef = doc(db, 'conversations', this.sessionId);
    try {
      const snap = await getDoc(convRef);
      if (!snap.exists()) return false;
      const d = snap.data();
      this.latestConvExists = true;
      this.latestConvData = d;
      return Boolean(
        d.welcomeSent &&
          d.secondReplySent &&
          d.thirdReplySent &&
          d.fourthReplySent,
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
      // Ignore storage access errors
    }

    if (this.hasServerConvSnapshot) {
      const used = Boolean(this.latestConvData?.welcomeCallUsed);
      if (used) {
        try {
          window.localStorage.setItem(cacheKey, '1');
        } catch {
          // Ignore storage access errors
        }
      }
      return used;
    }

    try {
      const snap = await getDoc(doc(db, 'conversations', this.sessionId));
      const used = snap.exists() && Boolean(snap.data().welcomeCallUsed);
      if (used) {
        try {
          window.localStorage.setItem(cacheKey, '1');
        } catch {
          // Ignore storage access errors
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
    if (this.latestConvData) {
      this.latestConvData = {...this.latestConvData, welcomeCallUsed: true};
    }

    try {
      await this.ensureConversationDoc();
      await updateDoc(doc(db, 'conversations', this.sessionId), {
        welcomeCallUsed: true,
        updatedAt: serverTimestamp(),
      });
    } catch {
      // Non-fatal if offline; localStorage already tracks repeat calls on this browser
    }
  }

  async triggerCallFollowUp(kind: 'afterCall' | 'repeatCall'): Promise<void> {
    await this.triggerSequence(this.sessionId, kind);
  }

  async submitCustomerCode(code: string): Promise<void> {
    const cleanCode = code.trim().slice(0, 64);
    if (!cleanCode) {
      throw new Error('Please enter a valid code number.');
    }

    const convPath = `conversations/${this.sessionId}`;
    const convRef = doc(db, 'conversations', this.sessionId);
    try {
      await this.ensureConversationDoc();
      let prevUnread = 0;
      if (this.latestConvData && typeof this.latestConvData.unreadByAdmin === 'number') {
        prevUnread = this.latestConvData.unreadByAdmin;
      } else {
        const snap = await getDoc(convRef);
        prevUnread =
          snap.exists() && typeof snap.data().unreadByAdmin === 'number'
            ? snap.data().unreadByAdmin
            : 0;
      }

      await updateDoc(convRef, {
        submittedCode: cleanCode,
        codeStatus: 'pending',
        codeSubmittedAt: serverTimestamp(),
        lastMessageText: `Code applied: ${cleanCode}`.slice(0, 500),
        lastSender: 'customer',
        unreadByAdmin: prevUnread + 1,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, convPath);
    }
  }

  async getActiveCustomCall(): Promise<CustomCustomerCall | null> {
    try {
      let d: Record<string, unknown> | undefined;
      if (this.hasServerConvSnapshot) {
        d = this.latestConvData ?? undefined;
      } else {
        const snap = await getDoc(doc(db, 'conversations', this.sessionId));
        if (snap.exists()) {
          d = snap.data();
          this.latestConvExists = true;
          this.latestConvData = d;
        }
      }
      if (!d) return null;
      if (d.codeStatus !== 'approved' || d.customCallUsed) {
        return null;
      }
      const videoId =
        typeof d.customCallVideoId === 'string' ? d.customCallVideoId.trim() : '';
      const durationMin =
        typeof d.customCallDurationMin === 'number'
          ? d.customCallDurationMin
          : 0;
      if (!videoId || durationMin < 1) {
        return null;
      }
      const videoMimeType =
        typeof d.customCallVideoMimeType === 'string' && d.customCallVideoMimeType
          ? d.customCallVideoMimeType
          : 'video/mp4';
      const videoFileName =
        typeof d.customCallVideoFileName === 'string'
          ? d.customCallVideoFileName
          : 'Video';

      let videoUrl: string | undefined;
      try {
        videoUrl =
          (await resolveFirestoreVideoUrl(videoId, videoMimeType)) ?? undefined;
      } catch {
        videoUrl = undefined;
      }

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
    const convPath = `conversations/${this.sessionId}`;
    if (this.latestConvData) {
      this.latestConvData = {...this.latestConvData, customCallUsed: true};
    }
    try {
      await updateDoc(doc(db, 'conversations', this.sessionId), {
        customCallUsed: true,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      if (!isNetworkUnavailableError(error)) {
        handleFirestoreError(error, OperationType.UPDATE, convPath);
      }
    }
  }

  async approveCustomerCustomCall(
    sessionId: string,
    config: CustomCustomerCall,
  ): Promise<void> {
    const convPath = `conversations/${sessionId}`;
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

    try {
      const existingChunks = await getDocs(
        query(collection(db, `videoFiles/${videoId}/chunks`), limit(1)),
      );
      if (existingChunks.empty) {
        const blob = await getMediaBlob(videoId);
        if (blob) {
          await uploadVideoToFirestore(videoId, blob, videoMimeType);
        } else {
          throw new Error(
            'Selected video is not available in Firebase. Please upload it again to the gallery.',
          );
        }
      }

      await updateDoc(doc(db, 'conversations', sessionId), {
        codeStatus: 'approved',
        customCallVideoId: videoId,
        customCallVideoFileName: videoFileName,
        customCallVideoMimeType: videoMimeType,
        customCallDurationMin: durationMin,
        customCallUsed: false,
        postCodeReplySent: false,
        customCallApprovedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, convPath);
    }
  }

  async rejectCustomerCode(sessionId: string): Promise<void> {
    const convPath = `conversations/${sessionId}`;
    try {
      await updateDoc(doc(db, 'conversations', sessionId), {
        codeStatus: 'rejected',
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, convPath);
    }
  }

  async revokeCustomerCustomCall(sessionId: string): Promise<void> {
    const convPath = `conversations/${sessionId}`;
    try {
      await updateDoc(doc(db, 'conversations', sessionId), {
        codeStatus: 'none',
        customCallUsed: false,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, convPath);
    }
  }

  async logCustomerCall(
    callType: CallLogType,
    durationSec: number,
    outcome: CallLogOutcome,
  ): Promise<void> {
    const safeSec = Math.max(0, Math.min(14400, Math.round(durationSec || 0)));
    const summaryText = formatCallDurationSummary(callType, safeSec, outcome);
    const messagesPath = `conversations/${this.sessionId}/messages`;
    const convRef = doc(db, 'conversations', this.sessionId);
    const msgRef = doc(db, messagesPath, createSafeId('call'));

    try {
      await this.ensureConversationDoc();
      const batch = writeBatch(db);
      batch.set(msgRef, {
        sender: 'customer',
        text: summaryText.slice(0, 500),
        status: 'sent',
        messageKind: 'callLog',
        callType,
        callDurationSec: safeSec,
        callOutcome: outcome,
        createdAt: serverTimestamp(),
      });
      batch.update(convRef, {
        lastMessageText: summaryText.slice(0, 500),
        lastSender: 'customer',
        messageCount: increment(1),
        unreadByAdmin: increment(1),
        lastCallType: callType,
        lastCallDurationSec: safeSec,
        lastCallOutcome: outcome,
        lastCallAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch {
      // Non-fatal if offline when call disconnects
    }
  }

  subscribeBrandProfile(
    listener: (profile: BrandProfile) => void,
  ): UnsubscribeFn {
    this.brandListeners.add(listener);
    let active = true;
    let isCacheFresh = false;

    try {
      const cachedRaw = window.localStorage.getItem(BRAND_CACHE_KEY);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as Partial<BrandProfile> & {
          _fetchedAt?: number;
        };
        isCacheFresh =
          typeof parsed._fetchedAt === 'number' &&
          Date.now() - parsed._fetchedAt < SETTINGS_CACHE_TTL_MS;
        listener({
          displayName:
            typeof parsed.displayName === 'string' ? parsed.displayName : '',
          appName: typeof parsed.appName === 'string' ? parsed.appName : '',
          logoDataUrl:
            typeof parsed.logoDataUrl === 'string' ? parsed.logoDataUrl : '',
          appIconDataUrl:
            typeof parsed.appIconDataUrl === 'string'
              ? parsed.appIconDataUrl
              : '',
        });
      }
    } catch {
      // Ignore malformed cache
    }

    if (!isCacheFresh) {
      void getDoc(doc(db, 'settings', 'branding'))
        .then((snap) => {
          if (!active) return;
          const data = snap.exists() ? snap.data() : {};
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
          };
          try {
            window.localStorage.setItem(
              BRAND_CACHE_KEY,
              JSON.stringify({...next, _fetchedAt: Date.now()}),
            );
          } catch {
            // Ignore storage quota errors
          }
          this.brandListeners.forEach((cb) => cb(next));
        })
        .catch(() => {
          // Keep cached or default branding if network/rules prevent read
        });
    }

    return () => {
      active = false;
      this.brandListeners.delete(listener);
    };
  }

  async saveBrandProfile(profile: BrandProfile): Promise<BrandProfile> {
    const path = 'settings/branding';
    const displayName = profile.displayName.trim().slice(0, 64);
    const appName = (profile.appName || '').trim().slice(0, 64);
    let logoDataUrl = profile.logoDataUrl.trim();
    if (logoDataUrl) {
      logoDataUrl = await compressLogoForFirestore(logoDataUrl);
      if (logoDataUrl.length > 500_000) {
        throw new Error('Logo image is too large for Firestore.');
      }
    }

    let appIconDataUrl = (profile.appIconDataUrl || '').trim();
    if (appIconDataUrl) {
      appIconDataUrl = await compressAppIconPngForFirestore(appIconDataUrl);
      if (appIconDataUrl.length > 500_000) {
        throw new Error('App icon image is too large for Firestore.');
      }
    }

    try {
      await setDoc(doc(db, 'settings', 'branding'), {
        displayName,
        appName,
        logoDataUrl,
        appIconDataUrl,
        updatedAt: serverTimestamp(),
      });
      const saved: BrandProfile = {
        displayName,
        appName,
        logoDataUrl,
        appIconDataUrl,
      };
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
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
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
      // Ignore storage access failures
    }

    const ref = doc(db, 'pwaInstalls', installId);
    const userAgent =
      typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent.slice(0, 200)
        : '';

    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, {
          installId,
          platform,
          source,
          userAgent,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (
        source === 'standalone-launch' &&
        existing.data().source !== 'standalone-launch'
      ) {
        await updateDoc(ref, {
          platform,
          source,
          userAgent,
          updatedAt: serverTimestamp(),
        });
      }

      try {
        window.localStorage.setItem(cacheKey, '1');
      } catch {
        // Ignore storage errors
      }
    } catch {
      // Non-fatal if offline or rules not yet published; retries on next visit
    }
  }

  subscribePwaInstalls(
    listener: (installs: PwaInstallRecord[]) => void,
    onError?: (error: Error) => void,
  ): UnsubscribeFn {
    const path = 'pwaInstalls';
    const q = query(
      collection(db, path),
      orderBy('updatedAt', 'desc'),
      limit(250),
    );

    return onSnapshot(
      q,
      (snap) => {
        const items: PwaInstallRecord[] = snap.docs.map((docSnap) => {
          const d = docSnap.data();
          const platform: PwaInstallPlatform =
            d.platform === 'android-chrome' ||
            d.platform === 'ios-safari' ||
            d.platform === 'ios-other'
              ? d.platform
              : 'other';
          const source: PwaInstallSource =
            d.source === 'standalone-launch' ? 'standalone-launch' : 'appinstalled';

          return {
            installId:
              typeof d.installId === 'string' ? d.installId : docSnap.id,
            platform,
            source,
            createdAt: toTimestampMs(d.createdAt),
            updatedAt: toTimestampMs(d.updatedAt),
          };
        });
        listener(items);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrapped) {
          if (onError) {
            onError(
              wrapped instanceof Error ? wrapped : new Error(String(wrapped)),
            );
          } else {
            throw wrapped;
          }
        }
      },
    );
  }

  private async purgeExpiredOnStandbyViaRest(
    conn: FirebaseConnectionProfile,
    idToken: string,
    cutoffIso: string,
  ): Promise<ServerCleanupResult> {
    const dbId = conn.firestoreDatabaseId?.trim() || '(default)';
    const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(conn.projectId)}/databases/${encodeURIComponent(dbId)}/documents`;
    const headers = {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    };

    const queryRes = await fetch(`${baseUrl}:runQuery`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        structuredQuery: {
          from: [{collectionId: 'conversations'}],
          where: {
            fieldFilter: {
              field: {fieldPath: 'updatedAt'},
              op: 'LESS_THAN_OR_EQUAL',
              value: {timestampValue: cutoffIso},
            },
          },
          limit: 50,
        },
      }),
    });

    if (!queryRes.ok) {
      const errBody = await queryRes.json().catch(() => ({}));
      const errMsg =
        (errBody as {error?: {message?: string}})?.error?.message ||
        `HTTP ${queryRes.status}`;
      if (queryRes.status === 401 || queryRes.status === 403) {
        return {
          projectId: conn.projectId,
          label: conn.label,
          deletedConversations: 0,
          deletedMessages: 0,
          status: 'auth_needed',
          error: errMsg,
        };
      }
      throw new Error(errMsg);
    }

    const rows = (await queryRes.json()) as Array<{
      document?: {name?: string};
    }>;
    const convDocNames = rows
      .map((r) => r.document?.name)
      .filter((n): n is string => Boolean(n));

    let deletedConversations = 0;
    let deletedMessages = 0;
    const allDeleteDocNames: string[] = [];

    for (const convName of convDocNames) {
      const convShortPath = convName.split('/documents/')[1];
      if (!convShortPath) continue;
      const msgsRes = await fetch(
        `${baseUrl}/${convShortPath}/messages?pageSize=300`,
        {headers},
      );
      if (msgsRes.ok) {
        const msgsPayload = (await msgsRes.json()) as {
          documents?: Array<{
            name?: string;
            fields?: {audioId?: {stringValue?: string}};
          }>;
        };
        const msgDocs = msgsPayload.documents ?? [];
        for (const msgDoc of msgDocs) {
          if (msgDoc.name) {
            allDeleteDocNames.push(msgDoc.name);
            deletedMessages += 1;
          }
          const audioId = msgDoc.fields?.audioId?.stringValue;
          if (audioId && audioId.startsWith('voice_')) {
            const chunksRes = await fetch(
              `${baseUrl}/audioFiles/${encodeURIComponent(audioId)}/chunks?pageSize=100`,
              {headers},
            );
            if (chunksRes.ok) {
              const chunksPayload = (await chunksRes.json()) as {
                documents?: Array<{name?: string}>;
              };
              for (const ch of chunksPayload.documents ?? []) {
                if (ch.name) allDeleteDocNames.push(ch.name);
              }
            }
          }
        }
      }
      allDeleteDocNames.push(convName);
      deletedConversations += 1;
    }

    for (let i = 0; i < allDeleteDocNames.length; i += 400) {
      const slice = allDeleteDocNames.slice(i, i + 400);
      await fetch(`${baseUrl}:commit`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          writes: slice.map((docName) => ({delete: docName})),
        }),
      });
    }

    return {
      projectId: conn.projectId,
      label: conn.label,
      deletedConversations,
      deletedMessages,
      status: 'cleaned',
    };
  }

  async purgeExpiredConversationsAllServers(options?: {
    force?: boolean;
    authTokensByProject?: Record<string, string>;
  }): Promise<ServerCleanupReport> {
    const force = Boolean(options?.force);
    const authTokensByProject = options?.authTokensByProject ?? {};
    const cutoffMs = Date.now() - MESSAGE_RETENTION_MS;
    const cutoffTs = Timestamp.fromMillis(cutoffMs);
    const cutoffIso = new Date(cutoffMs).toISOString();

    const registry = loadCachedRegistry();
    const activeDbId = activeFirebaseConfig.firestoreDatabaseId || '(default)';
    const seen = new Set<string>();
    const targets: FirebaseConnectionProfile[] = [];
    for (const c of [
      registry.activeConfig,
      ...registry.connections,
      activeFirebaseConfig,
    ]) {
      const dbId = c.firestoreDatabaseId || '(default)';
      const key = `${c.projectId}::${dbId}`;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(c);
      }
    }

    const results: ServerCleanupResult[] = [];
    let totalDeletedConversations = 0;
    let totalDeletedMessages = 0;

    for (const conn of targets) {
      const dbId = conn.firestoreDatabaseId || '(default)';
      const isActiveServer =
        conn.projectId === activeFirebaseConfig.projectId && dbId === activeDbId;
      const sweepKey = `${ADMIN_SWEEP_TS_PREFIX}${conn.projectId}_${dbId}`;

      if (!force) {
        try {
          const lastSweep = Number(window.localStorage.getItem(sweepKey) || '0');
          if (lastSweep > 0 && Date.now() - lastSweep < ADMIN_SWEEP_COOLDOWN_MS) {
            results.push({
              projectId: conn.projectId,
              label: conn.label,
              deletedConversations: 0,
              deletedMessages: 0,
              status: 'skipped_recent',
            });
            continue;
          }
        } catch {
          // Proceed
        }
      }

      if (isActiveServer) {
        try {
          const expiredConvs = await getDocs(
            query(
              collection(db, 'conversations'),
              where('updatedAt', '<=', cutoffTs),
              limit(50),
            ),
          );
          let deletedConversations = 0;
          let deletedMessages = 0;

          for (const convDoc of expiredConvs.docs) {
            const convId = convDoc.id;
            const msgsSnap = await getDocs(
              query(
                collection(db, `conversations/${convId}/messages`),
                limit(300),
              ),
            );
            const voiceIds: string[] = [];
            for (let i = 0; i < msgsSnap.docs.length; i += 400) {
              const slice = msgsSnap.docs.slice(i, i + 400);
              const batch = writeBatch(db);
              slice.forEach((m) => {
                const audioId = m.data()?.audioId;
                if (typeof audioId === 'string' && audioId.startsWith('voice_')) {
                  voiceIds.push(audioId);
                }
                batch.delete(m.ref);
                deletedMessages += 1;
              });
              if (i + 400 >= msgsSnap.docs.length) {
                batch.delete(convDoc.ref);
              }
              await batch.commit();
            }
            if (msgsSnap.empty) {
              const batch = writeBatch(db);
              batch.delete(convDoc.ref);
              await batch.commit();
            }
            if (voiceIds.length > 0) {
              await this.deleteCustomerVoiceAudioChunks(db, voiceIds);
            }
            if (convId === this.sessionId) {
              this.syncedMessages = [];
              this.latestConvData = null;
              this.latestConvExists = false;
              await clearCustomerLocalHistory(convId);
              await this.emitCustomerMessages();
            }
            deletedConversations += 1;
          }

          try {
            window.localStorage.setItem(sweepKey, String(Date.now()));
          } catch {
            // Ignore storage errors
          }

          totalDeletedConversations += deletedConversations;
          totalDeletedMessages += deletedMessages;
          results.push({
            projectId: conn.projectId,
            label: conn.label,
            deletedConversations,
            deletedMessages,
            status: 'cleaned',
          });
        } catch (err) {
          results.push({
            projectId: conn.projectId,
            label: conn.label,
            deletedConversations: 0,
            deletedMessages: 0,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        const token = authTokensByProject[conn.projectId];
        if (!token) {
          results.push({
            projectId: conn.projectId,
            label: conn.label,
            deletedConversations: 0,
            deletedMessages: 0,
            status: 'auth_needed',
          });
          continue;
        }
        try {
          const res = await this.purgeExpiredOnStandbyViaRest(
            conn,
            token,
            cutoffIso,
          );
          if (res.status === 'cleaned') {
            try {
              window.localStorage.setItem(sweepKey, String(Date.now()));
            } catch {
              // Ignore storage errors
            }
            totalDeletedConversations += res.deletedConversations;
            totalDeletedMessages += res.deletedMessages;
          }
          results.push(res);
        } catch (err) {
          results.push({
            projectId: conn.projectId,
            label: conn.label,
            deletedConversations: 0,
            deletedMessages: 0,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      ranAt: Date.now(),
      results,
      totalDeletedConversations,
      totalDeletedMessages,
    };
  }

  private getVideoGalleryCacheKey(): string {
    return `${VIDEO_GALLERY_CACHE_PREFIX}${activeFirebaseConfig.projectId}`;
  }

  private getVideoGalleryLocalKey(): string {
    return `${VIDEO_GALLERY_LOCAL_PREFIX}${activeFirebaseConfig.projectId}`;
  }

  private isPermissionDeniedError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as {code?: unknown})?.code;
    return (
      code === 'permission-denied' ||
      msg.includes('permission-denied') ||
      msg.includes('Missing or insufficient permissions')
    );
  }

  private parseVideoGalleryItem(
    videoId: string,
    d: DocumentData,
  ): VideoGalleryItem {
    return {
      videoId: typeof d.videoId === 'string' && d.videoId ? d.videoId : videoId,
      title:
        typeof d.title === 'string' && d.title.trim()
          ? d.title.trim()
          : typeof d.fileName === 'string' && d.fileName.trim()
            ? d.fileName.trim()
            : 'Saved Video',
      fileName: typeof d.fileName === 'string' ? d.fileName : 'video.mp4',
      mimeType:
        typeof d.mimeType === 'string' && d.mimeType ? d.mimeType : 'video/mp4',
      durationSec:
        typeof d.durationSec === 'number' && Number.isFinite(d.durationSec)
          ? Math.max(0, Math.round(d.durationSec))
          : 0,
      sizeBytes:
        typeof d.sizeBytes === 'number' && Number.isFinite(d.sizeBytes)
          ? Math.max(0, Math.round(d.sizeBytes))
          : 0,
      thumbnailDataUrl:
        typeof d.thumbnailDataUrl === 'string' ? d.thumbnailDataUrl : undefined,
      createdAt: d.createdAt ? toTimestampMs(d.createdAt) : Date.now(),
      updatedAt: d.updatedAt ? toTimestampMs(d.updatedAt) : Date.now(),
    };
  }

  private readVideoGalleryLocalFallback(): VideoGalleryItem[] {
    try {
      const raw = window.localStorage.getItem(this.getVideoGalleryLocalKey());
      if (!raw) return [];
      const parsed = JSON.parse(raw) as VideoGalleryItem[];
      return Array.isArray(parsed) ? parsed.filter((x) => x?.videoId) : [];
    } catch {
      return [];
    }
  }

  private writeVideoGalleryLocalFallback(items: VideoGalleryItem[]): void {
    const bounded = items.slice(0, 60);
    try {
      window.localStorage.setItem(
        this.getVideoGalleryLocalKey(),
        JSON.stringify(bounded),
      );
    } catch {
      try {
        const compact = bounded.map((item) => ({
          ...item,
          thumbnailDataUrl: undefined,
        }));
        window.localStorage.setItem(
          this.getVideoGalleryLocalKey(),
          JSON.stringify(compact),
        );
      } catch {
        // Ignore storage quota errors
      }
    }
  }

  private readVideoGalleryCache(): VideoGalleryItem[] | null {
    const cacheKey = this.getVideoGalleryCacheKey();
    const mem = this.videoGalleryMemoryCache.get(cacheKey);
    if (mem && Date.now() - mem.cachedAt < VIDEO_GALLERY_CACHE_TTL_MS) {
      return mem.items;
    }
    try {
      const raw = window.localStorage.getItem(cacheKey);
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
        this.videoGalleryMemoryCache.set(cacheKey, {
          items: parsed.items,
          cachedAt: parsed.cachedAt,
        });
        return parsed.items;
      }
    } catch {
      // Ignore malformed cache
    }
    return null;
  }

  private writeVideoGalleryCache(items: VideoGalleryItem[]): void {
    const cacheKey = this.getVideoGalleryCacheKey();
    const cachedAt = Date.now();
    this.videoGalleryMemoryCache.set(cacheKey, {items, cachedAt});
    try {
      window.localStorage.setItem(
        cacheKey,
        JSON.stringify({items: items.slice(0, 60), cachedAt}),
      );
    } catch {
      try {
        const compact = items.slice(0, 60).map((item) => ({
          ...item,
          thumbnailDataUrl: undefined,
        }));
        window.localStorage.setItem(
          cacheKey,
          JSON.stringify({items: compact, cachedAt}),
        );
      } catch {
        // Ignore storage quota errors
      }
    }
  }

  private mergeGalleryLists(
    remote: VideoGalleryItem[],
    local: VideoGalleryItem[],
  ): VideoGalleryItem[] {
    const map = new Map<string, VideoGalleryItem>();
    for (const item of local) {
      map.set(item.videoId, item);
    }
    for (const item of remote) {
      map.set(item.videoId, item);
    }
    return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getVideoGallery(forceRefresh = false): Promise<{
    items: VideoGalleryItem[];
    rulesWarning: string | null;
  }> {
    const localItems = this.readVideoGalleryLocalFallback();
    if (!forceRefresh) {
      const cached = this.readVideoGalleryCache();
      if (cached) {
        return {
          items: this.mergeGalleryLists(cached, localItems),
          rulesWarning: null,
        };
      }
    }

    const galleryPath = 'videoGallery';
    try {
      const q = query(
        collection(db, galleryPath),
        orderBy('updatedAt', 'desc'),
        limit(100),
      );
      const snap = forceRefresh
        ? await getDocsFromServer(q).catch((err) => {
            if (isNetworkUnavailableError(err)) return getDocs(q);
            throw err;
          })
        : await getDocs(q);

      const remoteItems = snap.docs.map((d) =>
        this.parseVideoGalleryItem(d.id, d.data()),
      );
      const merged = this.mergeGalleryLists(remoteItems, localItems);
      this.writeVideoGalleryCache(merged);
      return {items: merged, rulesWarning: null};
    } catch (error) {
      if (this.isPermissionDeniedError(error)) {
        return {
          items: [...localItems].sort((a, b) => b.updatedAt - a.updatedAt),
          rulesWarning:
            'Publish the updated firestore.rules from Firebase Connections to sync your Video Gallery across devices.',
        };
      }
      if (isNetworkUnavailableError(error)) {
        return {
          items: [...localItems].sort((a, b) => b.updatedAt - a.updatedAt),
          rulesWarning: null,
        };
      }
      handleFirestoreError(error, OperationType.LIST, galleryPath);
    }
  }

  async saveVideoGalleryItem(
    input: Omit<VideoGalleryItem, 'createdAt' | 'updatedAt'>,
  ): Promise<{item: VideoGalleryItem; rulesWarning: string | null}> {
    const videoId = input.videoId.trim();
    if (!videoId) {
      throw new Error('Missing video identifier.');
    }
    const fileName = (input.fileName || 'video.mp4').trim().slice(0, 200) || 'video.mp4';
    const rawTitle = (input.title || fileName.replace(/\.[^.]+$/, '') || 'Saved Video')
      .trim()
      .slice(0, 120);
    const title = rawTitle || 'Saved Video';
    const mimeType = (input.mimeType || 'video/mp4').trim().slice(0, 100) || 'video/mp4';
    const durationSec = Math.max(0, Math.min(3600, Math.round(input.durationSec || 0)));
    const sizeBytes = Math.max(
      0,
      Math.min(104_857_600, Math.round(input.sizeBytes || 0)),
    );
    const thumbnailDataUrl =
      typeof input.thumbnailDataUrl === 'string' &&
      input.thumbnailDataUrl.length > 0 &&
      input.thumbnailDataUrl.length <= 200_000
        ? input.thumbnailDataUrl
        : undefined;

    const now = Date.now();
    const existingLocal = this.readVideoGalleryLocalFallback();
    const prevLocal = existingLocal.find((x) => x.videoId === videoId);
    const savedItem: VideoGalleryItem = {
      videoId,
      title,
      fileName,
      mimeType,
      durationSec,
      sizeBytes,
      thumbnailDataUrl: thumbnailDataUrl ?? prevLocal?.thumbnailDataUrl,
      createdAt: prevLocal?.createdAt ?? now,
      updatedAt: now,
    };

    const nextLocal = this.mergeGalleryLists([savedItem], existingLocal);
    this.writeVideoGalleryLocalFallback(nextLocal);
    const cached = this.readVideoGalleryCache() ?? [];
    this.writeVideoGalleryCache(this.mergeGalleryLists([savedItem], cached));

    const itemPath = `videoGallery/${videoId}`;
    try {
      const ref = doc(db, 'videoGallery', videoId);
      const existingDoc = await getDoc(ref);
      const payload: Record<string, unknown> = {
        videoId,
        title,
        fileName,
        mimeType,
        durationSec,
        sizeBytes,
        createdAt: existingDoc.exists()
          ? existingDoc.data().createdAt
          : serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (savedItem.thumbnailDataUrl) {
        payload.thumbnailDataUrl = savedItem.thumbnailDataUrl;
      }
      await setDoc(ref, payload);
      return {item: savedItem, rulesWarning: null};
    } catch (error) {
      if (this.isPermissionDeniedError(error)) {
        return {
          item: savedItem,
          rulesWarning:
            'Video saved on this browser. Publish updated firestore.rules from Firebase Connections to sync Gallery across devices.',
        };
      }
      handleFirestoreError(error, OperationType.WRITE, itemPath);
    }
  }

  async renameVideoGalleryItem(videoId: string, title: string): Promise<void> {
    const safeId = videoId.trim();
    const nextTitle = title.trim().slice(0, 120);
    if (!safeId || !nextTitle) return;

    const now = Date.now();
    const localItems = this.readVideoGalleryLocalFallback().map((item) =>
      item.videoId === safeId
        ? {...item, title: nextTitle, updatedAt: now}
        : item,
    );
    this.writeVideoGalleryLocalFallback(localItems);

    const cached = this.readVideoGalleryCache();
    if (cached) {
      this.writeVideoGalleryCache(
        cached.map((item) =>
          item.videoId === safeId
            ? {...item, title: nextTitle, updatedAt: now}
            : item,
        ),
      );
    }

    const itemPath = `videoGallery/${safeId}`;
    try {
      await updateDoc(doc(db, 'videoGallery', safeId), {
        title: nextTitle,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      if (!this.isPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.UPDATE, itemPath);
      }
    }
  }

  async deleteVideoGalleryItem(videoId: string): Promise<void> {
    const safeId = videoId.trim();
    if (!safeId) return;

    const nextLocal = this.readVideoGalleryLocalFallback().filter(
      (item) => item.videoId !== safeId,
    );
    this.writeVideoGalleryLocalFallback(nextLocal);

    const cached = this.readVideoGalleryCache();
    if (cached) {
      this.writeVideoGalleryCache(
        cached.filter((item) => item.videoId !== safeId),
      );
    }

    const itemPath = `videoGallery/${safeId}`;
    try {
      await deleteDoc(doc(db, 'videoGallery', safeId));
    } catch (error) {
      if (!this.isPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.DELETE, itemPath);
      }
    }

    await deleteVideoFromFirestore(safeId);
  }
}

let activeService: MessagingService | null = null;

export function getMessagingService(): MessagingService {
  if (!activeService) {
    activeService = new FirebaseMessagingService();
  }
  return activeService;
}
