import {initializeApp} from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from 'firebase/firestore';
import {
  checkRemoteActiveConnectionChanged,
  getBootstrappedFirebaseConfig,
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

export function triggerActiveConnectionSyncCheck(): void {
  if (typeof window === 'undefined' || failoverCheckInFlight) return;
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

export async function testConnection(): Promise<void> {
  if (connectionTested) return;
  connectionTested = true;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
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
