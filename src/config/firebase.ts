import {initializeApp} from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  type User,
} from 'firebase/auth';
import {
  clearIndexedDbPersistence,
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  terminate,
  type Firestore,
} from 'firebase/firestore';
import {
  bootstrapFirebaseConfig,
  checkRemoteActiveConnectionChanged,
  clearCachedFirebaseConnectionConfig,
  getBootstrappedFirebaseConfig,
  hasRemoteConnectionsApi,
} from '../services/firebaseConnections';

export const ADMIN_EMAIL = 'gameghor45@gmail.com';

export const activeFirebaseConfig = getBootstrappedFirebaseConfig();

const app = initializeApp({
  apiKey: activeFirebaseConfig.apiKey,
  authDomain: activeFirebaseConfig.authDomain,
  projectId: activeFirebaseConfig.projectId,
  storageBucket: activeFirebaseConfig.storageBucket || undefined,
  messagingSenderId: activeFirebaseConfig.messagingSenderId || undefined,
  appId: activeFirebaseConfig.appId,
  measurementId: activeFirebaseConfig.measurementId || undefined,
});

function createPersistentFirestore(): Firestore {
  const rawDbId = activeFirebaseConfig.firestoreDatabaseId?.trim();
  const namedDbId = rawDbId && rawDbId !== '(default)' ? rawDbId : undefined;
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      namedDbId,
    );
  } catch {
    return namedDbId ? getFirestore(app, namedDbId) : getFirestore(app);
  }
}

export const db = createPersistentFirestore();
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({prompt: 'select_account'});

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

let failoverCheckInFlight = false;
let lastFailoverCheckAt = 0;

export function triggerActiveConnectionSyncCheck(force = false): void {
  if (typeof window === 'undefined' || failoverCheckInFlight) return;
  const now = Date.now();
  if (!force && now - lastFailoverCheckAt < 30_000) return;
  lastFailoverCheckAt = now;
  failoverCheckInFlight = true;
  void checkRemoteActiveConnectionChanged(
    activeFirebaseConfig.projectId,
    activeFirebaseConfig.firestoreDatabaseId || '(default)',
  )
    .then((changed) => {
      if (changed) {
        window.location.reload();
      }
    })
    .finally(() => {
      failoverCheckInFlight = false;
    });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      window.setTimeout(() => resolve(undefined), ms);
    }),
  ]);
}

/**
 * Clears stale Firebase configuration, Firestore local SDK cache, branding/call
 * caches, and Service Worker HTTP caches, then reloads cleanly from the network.
 * Preserves all customer chat history, session identity, outbox queue, and audio blobs.
 */
export async function performFullSystemRefresh(): Promise<void> {
  if (typeof window === 'undefined') return;

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    triggerActiveConnectionSyncCheck();
    return;
  }

  const hasRemoteApi = await withTimeout(
    hasRemoteConnectionsApi().catch(() => false),
    1200,
  );
  if (hasRemoteApi) {
    clearCachedFirebaseConnectionConfig();
  }
  try {
    window.localStorage.removeItem('chat_brand_profile_v1');
    window.localStorage.removeItem('chat_welcome_call_config_v1');
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (
        k &&
        (k.startsWith('chat_seq_cfg_v1_') ||
          k.startsWith('chat_fb_conn_tested_v1_') ||
          k.startsWith('chat_video_gallery_v1_'))
      ) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => window.localStorage.removeItem(k));
  } catch {
    // Ignore localStorage cleanup errors
  }

  // Close active Firestore connections and clear only Firestore SDK's own local cache
  await withTimeout(terminate(db).catch(() => {}), 1000);
  await withTimeout(clearIndexedDbPersistence(db).catch(() => {}), 1000);

  if (
    typeof indexedDB !== 'undefined' &&
    typeof indexedDB.databases === 'function'
  ) {
    try {
      const dbs = await withTimeout(indexedDB.databases(), 1000);
      if (Array.isArray(dbs)) {
        const firestoreDbDeletions = dbs
          .map((d) => d.name)
          .filter(
            (name): name is string =>
              typeof name === 'string' && name.startsWith('firestore/'),
          )
          .map(
            (name) =>
              new Promise<void>((resolve) => {
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  resolve();
                };
                window.setTimeout(finish, 800);
                try {
                  const req = indexedDB.deleteDatabase(name);
                  req.onsuccess = finish;
                  req.onerror = finish;
                  req.onblocked = finish;
                } catch {
                  finish();
                }
              }),
          );
        await Promise.all(firestoreDbDeletions);
      }
    } catch {
      // Ignore IndexedDB enumeration failures
    }
  }

  // Clear PWA Cache Storage & unregister stale Service Workers so fresh bundle + config load
  if ('caches' in window) {
    try {
      const keys = await withTimeout(window.caches.keys(), 1000);
      if (Array.isArray(keys)) {
        await Promise.all(
          keys.map((key) => window.caches.delete(key).catch(() => false)),
        );
      }
    } catch {
      // Ignore cache deletion errors
    }
  }

  if ('serviceWorker' in navigator) {
    try {
      const regs = await withTimeout(
        navigator.serviceWorker.getRegistrations(),
        1000,
      );
      if (Array.isArray(regs)) {
        await Promise.all(
          regs.map((reg) => reg.unregister().catch(() => false)),
        );
      }
    } catch {
      // Ignore service worker unregister errors
    }
  }

  // Warm up fresh server config before reloading (no-op on pure static hosting)
  await withTimeout(bootstrapFirebaseConfig().catch(() => undefined), 1200);

  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('_r', Date.now().toString(36));
  window.location.replace(nextUrl.toString());
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errorMsg = error instanceof Error ? error.message : String(error);
  const lower = errorMsg.toLowerCase();
  if (lower.includes('quota exceeded') || lower.includes('resource-exhausted')) {
    triggerActiveConnectionSyncCheck();
  }

  const errInfo: FirestoreErrorInfo = {
    error: errorMsg,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function isFirebaseConfigured(): boolean {
  return Boolean(
    activeFirebaseConfig.apiKey &&
      activeFirebaseConfig.projectId &&
      activeFirebaseConfig.appId &&
      activeFirebaseConfig.firestoreDatabaseId,
  );
}

export function isAdminUser(user: User | null): boolean {
  if (!user) return false;
  return (
    user.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase() &&
    user.emailVerified === true
  );
}

let connectionTested = false;
const CONNECTION_TEST_TTL_MS = 6 * 60 * 60 * 1000;

export async function testConnection(): Promise<void> {
  if (connectionTested) return;
  connectionTested = true;

  const cacheKey = `chat_fb_conn_tested_v1_${activeFirebaseConfig.projectId}`;
  try {
    if (typeof window !== 'undefined') {
      const lastTested = Number(window.localStorage.getItem(cacheKey) || '0');
      if (lastTested > 0 && Date.now() - lastTested < CONNECTION_TEST_TTL_MS) {
        return;
      }
    }
  } catch {
    // Proceed with connection test
  }

  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(cacheKey, String(Date.now()));
      }
    } catch {
      // Ignore storage errors
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();
