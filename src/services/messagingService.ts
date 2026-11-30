import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  increment,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type DocumentData,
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
  UnsubscribeFn,
  WelcomeCallConfig,
  WelcomeConfig,
  WelcomeMessageItem,
} from '../types/chat';
import {
  compressAppIconPngForFirestore,
  compressImageForFirestore,
  compressLogoForFirestore,
  resolveFirestoreAudioUrl,
  resolveFirestoreVideoUrl,
  uploadAudioToFirestore,
  uploadVideoToFirestore,
} from './firebaseMedia';
import {getAudioBlob, getMediaBlob} from './mediaStorage';
import {
  appendArchivedMessages,
  enqueueOutboxMessage,
  getOrCreateBrowserSessionId,
  getOrCreatePwaInstallId,
  getRecordedSessionProject,
  loadArchivedMessages,
  loadCachedMessages,
  loadOutboxQueue,
  outboxItemsToChatMessages,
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

  private async markStageCompleted(
    sessionId: string,
    key: SequenceKey,
  ): Promise<void> {
    const field = STAGE_COMPLETED_FIELD_MAP[key];
    if (!field) return;
    const convRef = doc(db, 'conversations', sessionId);
    try {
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
      const q = query(collection(db, path), orderBy('createdAt', 'asc'));
      const snap = await getDocs(q);
      const mapped = await mapSnapshotToMessages(snap);
      await saveCachedMessages(this.sessionId, mapped);
      const [archived, queue] = await Promise.all([
        loadArchivedMessages(this.sessionId),
        loadOutboxQueue(this.sessionId),
      ]);
      const queuedMsgs = await outboxItemsToChatMessages(queue);
      const byId = new Map<string, ChatMessage>();
      for (const msg of archived) byId.set(msg.id, msg);
      for (const msg of mapped) byId.set(msg.id, msg);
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
      await this.emitCustomerMessages();

      const path = `conversations/${this.sessionId}/messages`;
      const q = query(collection(db, path), orderBy('createdAt', 'asc'));

      unsubSnapshot = onSnapshot(
        q,
        (snap) => {
          const gen = ++snapshotGen;
          void mapSnapshotToMessages(snap).then(async (mapped) => {
            if (!active || gen !== snapshotGen) return;
            if (mapped.length > 0 || !snap.metadata.fromCache) {
              if (
                mapped.length === 0 &&
                !snap.metadata.fromCache &&
                this.syncedMessages.length > 0
              ) {
                const recordedProject = await getRecordedSessionProject(
                  this.sessionId,
                );
                if (!recordedProject) {
                  try {
                    const convSnap = await getDocFromServer(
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

              if (!snap.metadata.fromCache) {
                await setRecordedSessionProject(
                  this.sessionId,
                  activeFirebaseConfig.projectId,
                );
              }

              this.syncedMessages = mapped;
              await saveCachedMessages(this.sessionId, mapped);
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
    const q = query(collection(db, path), orderBy('createdAt', 'asc'));
    let active = true;
    let snapshotGen = 0;

    const unsub = onSnapshot(
      q,
      (snap) => {
        const gen = ++snapshotGen;
        void mapSnapshotToMessages(snap).then((mapped) => {
          if (!active || gen !== snapshotGen) return;
          listener(mapped);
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
          if (!snap.exists()) {
            listener(null);
            return;
          }
          listener(parseConversationSummary(snap.id, snap.data()));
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
    const q = query(collection(db, path), orderBy('updatedAt', 'desc'));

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

    await this.runSerializedCommit(async () => {
      try {
        let convSnap;
        try {
          convSnap = await getDocFromServer(convRef);
        } catch (serverErr) {
          if (!isNetworkUnavailableError(serverErr)) {
            throw serverErr;
          }
          convSnap = await getDoc(convRef);
        }

        const batch = writeBatch(db);
        const replyAlreadyInFlight = this.hasActiveOrPendingReply(
          this.sessionId,
        );

        if (!convSnap.exists()) {
          triggerKey = replyAlreadyInFlight ? null : 'welcome';
          batch.set(convRef, {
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
          });
        } else {
          const existingData = convSnap.data();
          const wasWelcomeSent = Boolean(existingData.welcomeSent);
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

        if (triggerKey) {
          savePendingStage(this.sessionId, triggerKey);
          const reservationId = createSafeId('seqres');
          this.activeSequenceReservations.add(reservationId);
          void this.triggerSequence(this.sessionId, triggerKey, reservationId);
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
    const convPath = `conversations/${this.sessionId}`;
    const convRef = doc(db, 'conversations', this.sessionId);
    try {
      const convSnap = await getDoc(convRef);
      if (!convSnap.exists()) {
        await setDoc(convRef, {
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
        });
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

      const convSnap = await getDoc(convRef);
      if (!convSnap.exists()) {
        if (sessionId === this.sessionId) {
          await this.ensureConversationDoc();
        } else {
          return;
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

    if (pending.length === 0 && !pendingStage) {
      try {
        const convSnap = await getDocFromServer(
          doc(db, 'conversations', sessionId),
        );
        if (
          convSnap.exists() &&
          convSnap.data().messageCount > 0 &&
          convSnap.data().welcomeSent !== true &&
          !convSnap.data().lastCallAt
        ) {
          pendingStage = 'welcome';
          savePendingStage(sessionId, 'welcome');
        }
      } catch {
        // Ignore network check failures
      }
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
          try {
            const convSnap = await getDocFromServer(
              doc(db, 'conversations', sessionId),
            );
            if (convSnap.exists() && convSnap.data().welcomeSent !== true) {
              effectiveKey = 'welcome';
            }
          } catch {
            // Proceed if server check unavailable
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
            true,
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
      collection(db, `audioFiles/${storageId}/chunks`),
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
    }
    savePendingReplies(sessionId, []);
    savePendingStage(sessionId, null);

    const messagesPath = `conversations/${sessionId}/messages`;
    try {
      const snap = await getDocs(collection(db, messagesPath));
      const batch = writeBatch(db);
      snap.docs.forEach((d) => {
        batch.delete(d.ref);
      });
      batch.delete(doc(db, 'conversations', sessionId));
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, messagesPath);
    }
  }

  async getSequenceConfig(
    key: SequenceKey,
    resolveAudioUrls = true,
  ): Promise<WelcomeConfig> {
    const settingsPath = `settings/${key}`;
    const itemsPath = `settings/${key}/items`;
    try {
      const settingsRef = doc(db, 'settings', key);
      const itemsQuery = query(collection(db, itemsPath), orderBy('order', 'asc'));

      let settingsSnap;
      let itemsSnap;
      try {
        settingsSnap = await getDocFromServer(settingsRef);
        itemsSnap = await getDocsFromServer(itemsQuery);
      } catch (serverErr) {
        if (!isNetworkUnavailableError(serverErr)) {
          throw serverErr;
        }
        settingsSnap = await getDoc(settingsRef);
        itemsSnap = await getDocs(itemsQuery);
        if (!settingsSnap.exists() && itemsSnap.empty) {
          throw serverErr;
        }
      }

      const enabled =
        settingsSnap.exists() && typeof settingsSnap.data().enabled === 'boolean'
          ? settingsSnap.data().enabled
          : true;

      const messages: WelcomeMessageItem[] = await Promise.all(
        itemsSnap.docs.map(async (itemDoc) => {
          const d = itemDoc.data();
          const type = d.type === 'audio' ? 'audio' : 'text';
          const text = typeof d.text === 'string' ? d.text : '';
          let audio: WelcomeMessageItem['audio'];

          if (type === 'audio' && typeof d.audioId === 'string' && d.audioId) {
            const mimeType =
              typeof d.mimeType === 'string' ? d.mimeType : 'audio/mpeg';
            let url: string | undefined;
            if (resolveAudioUrls) {
              try {
                url =
                  (await resolveFirestoreAudioUrl(d.audioId, mimeType)) ??
                  undefined;
              } catch {
                url = undefined;
              }
            }
            audio = {
              storageId: d.audioId,
              fileName:
                typeof d.fileName === 'string' ? d.fileName : 'Audio recording',
              mimeType,
              durationSec:
                typeof d.durationSec === 'number' ? d.durationSec : 1,
              url,
            };
          }

          return {
            id: itemDoc.id,
            type,
            text,
            audio,
          };
        }),
      );

      return {enabled, messages};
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
            collection(db, `audioFiles/${item.audio.storageId}/chunks`),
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
      return await this.getSequenceConfig(key);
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
          collection(db, `videoFiles/${videoId}/chunks`),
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

      const saved = await this.getWelcomeCallConfig();
      try {
        const cacheCopy: WelcomeCallConfig = {
          enabled: saved.enabled,
          videoId: saved.videoId,
          videoFileName: saved.videoFileName,
          videoMimeType: saved.videoMimeType,
          videoDurationSec: saved.videoDurationSec,
          callDurationSec: saved.callDurationSec,
          ringDurationSec: saved.ringDurationSec,
        };
        window.localStorage.setItem(
          WELCOME_CALL_CACHE_KEY,
          JSON.stringify(cacheCopy),
        );
      } catch {
        // Ignore storage quota errors
      }
      return saved;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  subscribeWelcomeCallConfig(
    listener: (config: WelcomeCallConfig) => void,
  ): UnsubscribeFn {
    let active = true;
    try {
      const cachedRaw = window.localStorage.getItem(WELCOME_CALL_CACHE_KEY);
      if (cachedRaw) {
        const parsed = this.parseWelcomeCallDoc(
          JSON.parse(cachedRaw) as DocumentData,
        );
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

    const callRef = doc(db, 'settings', 'welcomeCall');
    const unsub = onSnapshot(
      callRef,
      (snap) => {
        const parsed = this.parseWelcomeCallDoc(
          snap.exists() ? snap.data() : undefined,
        );
        try {
          window.localStorage.setItem(
            WELCOME_CALL_CACHE_KEY,
            JSON.stringify(parsed),
          );
        } catch {
          // Ignore storage quota errors
        }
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
      },
      () => {
        // Keep cached or default welcome call config if offline
      },
    );

    return () => {
      active = false;
      unsub();
    };
  }

  async hasCompletedFourReplies(): Promise<boolean> {
    const convRef = doc(db, 'conversations', this.sessionId);
    try {
      let snap;
      try {
        snap = await getDocFromServer(convRef);
      } catch (serverErr) {
        if (!isNetworkUnavailableError(serverErr)) {
          throw serverErr;
        }
        snap = await getDoc(convRef);
      }
      if (!snap.exists()) return false;
      const d = snap.data();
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
      const snap = await getDoc(convRef);
      const prevUnread =
        snap.exists() && typeof snap.data().unreadByAdmin === 'number'
          ? snap.data().unreadByAdmin
          : 0;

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
      const snap = await getDoc(doc(db, 'conversations', this.sessionId));
      if (!snap.exists()) return null;
      const d = snap.data();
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
        collection(db, `videoFiles/${videoId}/chunks`),
      );
      if (existingChunks.empty) {
        const blob = await getMediaBlob(videoId);
        if (blob) {
          await uploadVideoToFirestore(videoId, blob, videoMimeType);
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
    try {
      const cachedRaw = window.localStorage.getItem(BRAND_CACHE_KEY);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as Partial<BrandProfile>;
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

    const brandingRef = doc(db, 'settings', 'branding');
    return onSnapshot(
      brandingRef,
      (snap) => {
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
          window.localStorage.setItem(BRAND_CACHE_KEY, JSON.stringify(next));
        } catch {
          // Ignore storage quota errors
        }
        listener(next);
      },
      () => {
        // Keep cached or default branding if network/rules prevent read
      },
    );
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
        window.localStorage.setItem(BRAND_CACHE_KEY, JSON.stringify(saved));
      } catch {
        // Ignore storage quota errors
      }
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
    const q = query(collection(db, path), orderBy('updatedAt', 'desc'));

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
}

let activeService: MessagingService | null = null;

export function getMessagingService(): MessagingService {
  if (!activeService) {
    activeService = new FirebaseMessagingService();
  }
  return activeService;
}
