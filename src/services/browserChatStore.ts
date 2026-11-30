import type {ChatMessage, SendMessagePayload} from '../types/chat';
import type {FirebaseConnectionProfile} from './firebaseConnections';
import {getAudioUrl} from './mediaStorage';

export const MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;

const SESSION_KEY = 'chat_customer_session_id_v1';
const INSTALL_ID_KEY = 'chat_pwa_install_id_v1';
const SESSION_PROJECT_PREFIX = 'chat_session_project_v1_';
const SESSION_PROFILES_PREFIX = 'chat_session_profiles_v1_';
const CACHE_DB_NAME = 'chat_browser_store_v1';
const MESSAGES_STORE = 'messages_cache';
const ARCHIVE_STORE = 'archived_messages_cache';
const OUTBOX_STORE = 'outbox_queue';
const META_STORE = 'browser_meta';
const SESSION_REGEX = /^[a-zA-Z0-9_-]{16,64}$/;

export interface QueuedOutgoingMessage {
  localId: string;
  createdAt: number;
  payload: SendMessagePayload;
}

function createSafeSessionId(): string {
  const raw =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  return `cust_${raw.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

function readCookie(name: string): string | null {
  try {
    if (typeof document === 'undefined') return null;
    const prefix = `${name}=`;
    const parts = document.cookie.split(';');
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
    return null;
  } catch {
    return null;
  }
}

function writeCookie(name: string, value: string): void {
  try {
    if (typeof document === 'undefined') return;
    const maxAgeSec = 60 * 60 * 24 * 365; // 1 year
    const secureFlag =
      typeof window !== 'undefined' && window.location.protocol === 'https:'
        ? '; Secure'
        : '';
    document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${maxAgeSec}; Path=/; SameSite=Lax${secureFlag}`;
  } catch {
    // Ignore cookie write failures
  }
}

function openBrowserDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(CACHE_DB_NAME, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(MESSAGES_STORE)) {
          db.createObjectStore(MESSAGES_STORE);
        }
        if (!db.objectStoreNames.contains(ARCHIVE_STORE)) {
          db.createObjectStore(ARCHIVE_STORE);
        }
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          db.createObjectStore(OUTBOX_STORE);
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openBrowserDb();
  if (!db) return null;
  const result = await new Promise<T | null>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  db.close();
  return result;
}

async function idbSet<T>(
  storeName: string,
  key: string,
  value: T,
): Promise<void> {
  const db = await openBrowserDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

export function requestPersistentBrowserStorage(): void {
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.persist === 'function'
    ) {
      void navigator.storage.persist().catch(() => {});
    }
  } catch {
    // Ignore unsupported environments
  }
}

export function mirrorSessionIdEverywhere(sessionId: string): void {
  try {
    window.localStorage.setItem(SESSION_KEY, sessionId);
  } catch {
    // Ignore localStorage quota issues
  }
  writeCookie(SESSION_KEY, sessionId);
  void idbSet(META_STORE, SESSION_KEY, sessionId);
}

/**
 * Recognizes the customer's browser synchronously using localStorage + 1-year Cookie
 * and mirrors the identity into IndexedDB so returning sessions (even 10-13+ hours later
 * or across offline restarts) retain the exact same conversation identity.
 */
export function getOrCreateBrowserSessionId(): string {
  requestPersistentBrowserStorage();

  try {
    const fromLocal = window.localStorage.getItem(SESSION_KEY);
    if (fromLocal && SESSION_REGEX.test(fromLocal)) {
      mirrorSessionIdEverywhere(fromLocal);
      return fromLocal;
    }
  } catch {
    // Continue to cookie fallback
  }

  const fromCookie = readCookie(SESSION_KEY);
  if (fromCookie && SESSION_REGEX.test(fromCookie)) {
    mirrorSessionIdEverywhere(fromCookie);
    return fromCookie;
  }

  const created = createSafeSessionId();
  mirrorSessionIdEverywhere(created);
  return created;
}

/**
 * Checks if an older sessionId survived in IndexedDB when localStorage & cookie were missing.
 */
export async function recoverIndexedDbSessionId(): Promise<string | null> {
  const saved = await idbGet<string>(META_STORE, SESSION_KEY);
  if (typeof saved === 'string' && SESSION_REGEX.test(saved)) {
    mirrorSessionIdEverywhere(saved);
    return saved;
  }
  return null;
}

function mirrorInstallIdEverywhere(installId: string): void {
  try {
    window.localStorage.setItem(INSTALL_ID_KEY, installId);
  } catch {
    // Ignore localStorage quota issues
  }
  writeCookie(INSTALL_ID_KEY, installId);
  void idbSet(META_STORE, INSTALL_ID_KEY, installId);
}

/**
 * Generates or returns a persistent per-device ID used to deduplicate PWA installs
 * across appinstalled events and standalone Home Screen launches.
 */
export function getOrCreatePwaInstallId(): string {
  try {
    const fromLocal = window.localStorage.getItem(INSTALL_ID_KEY);
    if (fromLocal && SESSION_REGEX.test(fromLocal)) {
      mirrorInstallIdEverywhere(fromLocal);
      return fromLocal;
    }
  } catch {
    // Continue to cookie fallback
  }

  const fromCookie = readCookie(INSTALL_ID_KEY);
  if (fromCookie && SESSION_REGEX.test(fromCookie)) {
    mirrorInstallIdEverywhere(fromCookie);
    return fromCookie;
  }

  const raw =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  const created = `inst_${raw.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  mirrorInstallIdEverywhere(created);
  return created;
}

export function isExpiredTimestamp(
  timestampMs: number,
  nowMs = Date.now(),
): boolean {
  return (
    Number.isFinite(timestampMs) &&
    timestampMs > 0 &&
    nowMs - timestampMs >= MESSAGE_RETENTION_MS
  );
}

export function pruneExpiredMessages(
  messages: ChatMessage[],
  nowMs = Date.now(),
): {kept: ChatMessage[]; expired: ChatMessage[]} {
  const kept: ChatMessage[] = [];
  const expired: ChatMessage[] = [];
  for (const msg of messages) {
    if (isExpiredTimestamp(msg.timestamp, nowMs)) {
      expired.push(msg);
    } else {
      kept.push(msg);
    }
  }
  return {kept, expired};
}

function stripEphemeralBlobUrls(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => ({
    ...msg,
    audio: msg.audio
      ? {
          ...msg.audio,
          url: msg.audio.url.startsWith('blob:') ? '' : msg.audio.url,
        }
      : undefined,
  }));
}

export async function saveCachedMessages(
  sessionId: string,
  messages: ChatMessage[],
): Promise<void> {
  const {kept} = pruneExpiredMessages(messages);
  const sanitized = stripEphemeralBlobUrls(kept);
  await idbSet(MESSAGES_STORE, sessionId, sanitized);

  try {
    if (sanitized.length === 0) {
      window.localStorage.removeItem(`chat_cache_${sessionId}`);
    } else {
      const compact = sanitized.slice(-150);
      window.localStorage.setItem(
        `chat_cache_${sessionId}`,
        JSON.stringify(compact),
      );
    }
  } catch {
    // Ignore localStorage quota errors when large images are cached in IndexedDB
  }
}

async function hydrateMessageMediaUrls(
  raw: ChatMessage[],
): Promise<ChatMessage[]> {
  if (!raw || raw.length === 0) return [];
  return Promise.all(
    raw.map(async (msg) => {
      if (msg.audio?.storageId && !msg.audio.url) {
        const url = (await getAudioUrl(msg.audio.storageId)) ?? '';
        return {
          ...msg,
          audio: {
            ...msg.audio,
            url,
          },
        };
      }
      return msg;
    }),
  );
}

export async function loadCachedMessages(
  sessionId: string,
): Promise<ChatMessage[]> {
  let raw: ChatMessage[] | null = await idbGet<ChatMessage[]>(
    MESSAGES_STORE,
    sessionId,
  );

  if (!raw) {
    try {
      const lsRaw = window.localStorage.getItem(`chat_cache_${sessionId}`);
      if (lsRaw) {
        const parsed = JSON.parse(lsRaw);
        if (Array.isArray(parsed)) {
          raw = parsed as ChatMessage[];
        }
      }
    } catch {
      raw = null;
    }
  }

  const list = raw ?? [];
  const {kept, expired} = pruneExpiredMessages(list);
  if (expired.length > 0) {
    await saveCachedMessages(sessionId, kept);
  }

  return hydrateMessageMediaUrls(kept);
}

export async function loadArchivedMessages(
  sessionId: string,
): Promise<ChatMessage[]> {
  let raw: ChatMessage[] | null = await idbGet<ChatMessage[]>(
    ARCHIVE_STORE,
    sessionId,
  );

  if (!raw) {
    try {
      const lsRaw = window.localStorage.getItem(`chat_archive_${sessionId}`);
      if (lsRaw) {
        const parsed = JSON.parse(lsRaw);
        if (Array.isArray(parsed)) {
          raw = parsed as ChatMessage[];
        }
      }
    } catch {
      raw = null;
    }
  }

  const list = raw ?? [];
  const {kept, expired} = pruneExpiredMessages(list);
  if (expired.length > 0) {
    const sanitized = stripEphemeralBlobUrls(kept);
    await idbSet(ARCHIVE_STORE, sessionId, sanitized);
    try {
      if (sanitized.length === 0) {
        window.localStorage.removeItem(`chat_archive_${sessionId}`);
      } else {
        window.localStorage.setItem(
          `chat_archive_${sessionId}`,
          JSON.stringify(sanitized.slice(-200)),
        );
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  return hydrateMessageMediaUrls(kept);
}

export async function appendArchivedMessages(
  sessionId: string,
  incoming: ChatMessage[],
): Promise<void> {
  if (!incoming || incoming.length === 0) return;

  const existing = await loadArchivedMessages(sessionId);
  const byId = new Map<string, ChatMessage>();

  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    if (!msg?.id) continue;
    byId.set(msg.id, msg);
  }

  const {kept} = pruneExpiredMessages(
    Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp),
  );
  const merged = stripEphemeralBlobUrls(kept);

  await idbSet(ARCHIVE_STORE, sessionId, merged);

  try {
    if (merged.length === 0) {
      window.localStorage.removeItem(`chat_archive_${sessionId}`);
    } else {
      const compact = merged.slice(-200);
      window.localStorage.setItem(
        `chat_archive_${sessionId}`,
        JSON.stringify(compact),
      );
    }
  } catch {
    // Ignore localStorage quota errors when archived images are stored in IndexedDB
  }
}

export async function getRecordedSessionProject(
  sessionId: string,
): Promise<string | null> {
  try {
    const fromLocal = window.localStorage.getItem(
      `${SESSION_PROJECT_PREFIX}${sessionId}`,
    );
    if (fromLocal) return fromLocal;
  } catch {
    // Ignore localStorage read failure
  }

  const fromIdb = await idbGet<string>(
    META_STORE,
    `${SESSION_PROJECT_PREFIX}${sessionId}`,
  );
  return typeof fromIdb === 'string' && fromIdb ? fromIdb : null;
}

export async function setRecordedSessionProject(
  sessionId: string,
  projectId: string,
): Promise<void> {
  if (!projectId) return;
  try {
    window.localStorage.setItem(
      `${SESSION_PROJECT_PREFIX}${sessionId}`,
      projectId,
    );
  } catch {
    // Ignore localStorage quota errors
  }
  await idbSet(META_STORE, `${SESSION_PROJECT_PREFIX}${sessionId}`, projectId);
}

/**
 * If the active Firebase project changed since this customer last connected,
 * preserve all cached chat messages in the persistent archive before syncing
 * the fresh Firestore stream for the new project.
 */
export async function syncSessionFirebaseProject(
  sessionId: string,
  activeProjectId: string,
): Promise<void> {
  if (!activeProjectId) return;
  const previousProjectId = await getRecordedSessionProject(sessionId);
  if (previousProjectId && previousProjectId !== activeProjectId) {
    const previousMessages = await loadCachedMessages(sessionId);
    if (previousMessages.length > 0) {
      await appendArchivedMessages(sessionId, previousMessages);
      await saveCachedMessages(sessionId, []);
    }
    await setRecordedSessionProject(sessionId, activeProjectId);
  }
}

export async function recordSessionFirebaseConnection(
  sessionId: string,
  profile: FirebaseConnectionProfile,
): Promise<void> {
  if (!sessionId || !profile?.projectId) return;
  const key = `${SESSION_PROFILES_PREFIX}${sessionId}`;
  const existing = await getRecordedSessionFirebaseConnections(sessionId);
  const dbId = profile.firestoreDatabaseId || '(default)';
  const idx = existing.findIndex(
    (p) =>
      p.projectId === profile.projectId &&
      (p.firestoreDatabaseId || '(default)') === dbId,
  );
  const next =
    idx >= 0
      ? existing.map((p, i) => (i === idx ? profile : p))
      : [...existing, profile];
  try {
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Ignore localStorage quota errors
  }
  await idbSet(META_STORE, key, next);
}

export async function getRecordedSessionFirebaseConnections(
  sessionId: string,
): Promise<FirebaseConnectionProfile[]> {
  const key = `${SESSION_PROFILES_PREFIX}${sessionId}`;
  try {
    const lsRaw = window.localStorage.getItem(key);
    if (lsRaw) {
      const parsed = JSON.parse(lsRaw);
      if (Array.isArray(parsed)) {
        return parsed as FirebaseConnectionProfile[];
      }
    }
  } catch {
    // Fallback to IndexedDB
  }
  const fromIdb = await idbGet<FirebaseConnectionProfile[]>(META_STORE, key);
  return Array.isArray(fromIdb) ? fromIdb : [];
}

export async function clearCustomerLocalHistory(
  sessionId: string,
): Promise<void> {
  await Promise.all([
    idbSet(MESSAGES_STORE, sessionId, []),
    idbSet(ARCHIVE_STORE, sessionId, []),
    idbSet(OUTBOX_STORE, sessionId, []),
  ]);
  try {
    window.localStorage.removeItem(`chat_cache_${sessionId}`);
    window.localStorage.removeItem(`chat_archive_${sessionId}`);
    window.localStorage.removeItem(`chat_outbox_${sessionId}`);
    window.localStorage.removeItem(`chat_pending_replies_v1_${sessionId}`);
    window.localStorage.removeItem(`chat_pending_stage_v1_${sessionId}`);
    window.localStorage.removeItem(`chat_welcome_call_used_v1_${sessionId}`);
  } catch {
    // Ignore storage removal errors
  }
}

export async function loadOutboxQueue(
  sessionId: string,
): Promise<QueuedOutgoingMessage[]> {
  let list: QueuedOutgoingMessage[] | null = await idbGet<
    QueuedOutgoingMessage[]
  >(OUTBOX_STORE, sessionId);
  if (!Array.isArray(list)) {
    try {
      const lsRaw = window.localStorage.getItem(`chat_outbox_${sessionId}`);
      if (lsRaw) {
        const parsed = JSON.parse(lsRaw);
        if (Array.isArray(parsed)) {
          list = parsed as QueuedOutgoingMessage[];
        }
      }
    } catch {
      list = null;
    }
  }
  const rawList = list ?? [];
  const now = Date.now();
  const kept = rawList.filter((item) => !isExpiredTimestamp(item.createdAt, now));
  if (kept.length !== rawList.length) {
    await saveOutboxQueue(sessionId, kept);
  }
  return kept;
}

async function saveOutboxQueue(
  sessionId: string,
  queue: QueuedOutgoingMessage[],
): Promise<void> {
  await idbSet(OUTBOX_STORE, sessionId, queue);
  try {
    if (queue.length === 0) {
      window.localStorage.removeItem(`chat_outbox_${sessionId}`);
    } else {
      window.localStorage.setItem(
        `chat_outbox_${sessionId}`,
        JSON.stringify(queue),
      );
    }
  } catch {
    // Ignore localStorage quota limits
  }
}

export async function enqueueOutboxMessage(
  sessionId: string,
  item: QueuedOutgoingMessage,
): Promise<void> {
  const current = await loadOutboxQueue(sessionId);
  const next = [...current, item];
  await saveOutboxQueue(sessionId, next);
}

export async function removeOutboxMessage(
  sessionId: string,
  localId: string,
): Promise<void> {
  const current = await loadOutboxQueue(sessionId);
  const next = current.filter((item) => item.localId !== localId);
  await saveOutboxQueue(sessionId, next);
}

export async function outboxItemsToChatMessages(
  queue: QueuedOutgoingMessage[],
): Promise<ChatMessage[]> {
  return Promise.all(
    queue.map(async (item) => {
      let audio = item.payload.audio;
      if (audio?.storageId && !audio.url) {
        const restoredUrl = (await getAudioUrl(audio.storageId)) ?? '';
        audio = {...audio, url: restoredUrl};
      }
      return {
        id: item.localId,
        text: (item.payload.text ?? '').trim(),
        sender: 'customer',
        timestamp: item.createdAt,
        status: 'queued',
        attachments: item.payload.attachments,
        audio,
      };
    }),
  );
}
