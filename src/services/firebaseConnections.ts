import {deleteApp, initializeApp} from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {doc, getDocFromServer, getFirestore} from 'firebase/firestore';
import defaultAppletConfig from '../../firebase-applet-config.json';

export interface FirebaseConnectionProfile {
  id: string;
  label: string;
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface FirebaseConnectionsRegistry {
  activeId: string;
  activeConfig: FirebaseConnectionProfile;
  connections: FirebaseConnectionProfile[];
  updatedAt: number;
}

export interface NewFirebaseConnectionInput {
  label: string;
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

export interface ConnectionTestResult {
  status: 'healthy' | 'quota_exceeded' | 'permission_denied' | 'offline' | 'error';
  message: string;
  latencyMs: number;
  testedAt: number;
}

const REGISTRY_CACHE_KEY = 'chat_firebase_connections_registry_v1';
const BASELINE_CONFIG_KEY = 'chat_firebase_build_baseline_v1';
const ADMIN_EMAIL = 'gameghor45@gmail.com';

let inMemoryActiveConfig: FirebaseConnectionProfile | null = null;

function getBuildBaselineSignature(): string {
  const dbId = defaultAppletConfig.firestoreDatabaseId?.trim() || '(default)';
  return `${defaultAppletConfig.projectId}::${dbId}`;
}

export function clearCachedFirebaseConnectionConfig(): void {
  inMemoryActiveConfig = null;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(REGISTRY_CACHE_KEY);
      window.localStorage.removeItem(BASELINE_CONFIG_KEY);
    }
  } catch {
    // Ignore storage removal errors
  }
}

function buildDefaultConnections(): FirebaseConnectionsRegistry {
  const now = Date.now();
  const primary: FirebaseConnectionProfile = {
    id: `conn_${defaultAppletConfig.projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    label: `Primary Firebase (${defaultAppletConfig.projectId})`,
    projectId: defaultAppletConfig.projectId,
    appId: defaultAppletConfig.appId,
    apiKey: defaultAppletConfig.apiKey,
    authDomain: defaultAppletConfig.authDomain,
    firestoreDatabaseId: defaultAppletConfig.firestoreDatabaseId || '(default)',
    storageBucket: defaultAppletConfig.storageBucket || '',
    messagingSenderId: defaultAppletConfig.messagingSenderId || '',
    measurementId: defaultAppletConfig.measurementId || '',
    oAuthClientId: defaultAppletConfig.oAuthClientId || '',
    recaptchaSiteKey: defaultAppletConfig.recaptchaSiteKey || '',
    createdAt: now,
    updatedAt: now,
  };

  const list: FirebaseConnectionProfile[] = [primary];

  if (defaultAppletConfig.projectId !== 'gen-lang-client-0471985658') {
    list.push({
      id: 'conn_gen_lang_client_0471985658',
      label: 'Previous Firebase (gen-lang-client-0471985658)',
      projectId: 'gen-lang-client-0471985658',
      appId: '1:594511054044:web:665158470902ce915da019',
      apiKey: 'AIzaSyCCyW2JRIAG8-Y0bAdjkjSzIJ1NcGYZxhg',
      authDomain: 'gen-lang-client-0471985658.firebaseapp.com',
      firestoreDatabaseId:
        'ai-studio-messages-f766f098-da33-4fd8-908e-89beb1bdd879',
      storageBucket: 'gen-lang-client-0471985658.firebasestorage.app',
      messagingSenderId: '594511054044',
      measurementId: '',
      oAuthClientId:
        '594511054044-knk7f13lrc4jbc49tr93cp0vsm0l3nke.apps.googleusercontent.com',
      recaptchaSiteKey: '',
      createdAt: now,
      updatedAt: now,
    });
  }

  return {
    activeId: primary.id,
    activeConfig: primary,
    connections: list,
    updatedAt: now,
  };
}

export function loadCachedRegistry(): FirebaseConnectionsRegistry {
  try {
    if (typeof window !== 'undefined') {
      const currentBaseline = getBuildBaselineSignature();
      const recordedBaseline = window.localStorage.getItem(BASELINE_CONFIG_KEY);
      if (recordedBaseline && recordedBaseline !== currentBaseline) {
        window.localStorage.removeItem(REGISTRY_CACHE_KEY);
      }
      window.localStorage.setItem(BASELINE_CONFIG_KEY, currentBaseline);

      const raw = window.localStorage.getItem(REGISTRY_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as FirebaseConnectionsRegistry;
        if (
          parsed &&
          parsed.activeConfig &&
          parsed.activeConfig.projectId &&
          parsed.activeConfig.apiKey &&
          Array.isArray(parsed.connections) &&
          parsed.connections.length > 0
        ) {
          return parsed;
        }
      }
    }
  } catch {
    // Fallback to static default
  }
  return buildDefaultConnections();
}

export function saveCachedRegistry(registry: FirebaseConnectionsRegistry): void {
  inMemoryActiveConfig = registry.activeConfig;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(
        BASELINE_CONFIG_KEY,
        getBuildBaselineSignature(),
      );
      window.localStorage.setItem(REGISTRY_CACHE_KEY, JSON.stringify(registry));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function getBootstrappedFirebaseConfig(): FirebaseConnectionProfile {
  if (inMemoryActiveConfig) {
    return inMemoryActiveConfig;
  }
  const cached = loadCachedRegistry();
  inMemoryActiveConfig = cached.activeConfig;
  return cached.activeConfig;
}

export async function bootstrapFirebaseConfig(): Promise<FirebaseConnectionProfile> {
  if (typeof window === 'undefined') {
    return getBootstrappedFirebaseConfig();
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 2500);

  try {
    const res = await fetch('/api/firebase-connections', {
      method: 'GET',
      headers: {Accept: 'application/json'},
      cache: 'no-store',
      signal: controller.signal,
    });
    if (res.ok) {
      const data = (await res.json()) as FirebaseConnectionsRegistry;
      if (data?.activeConfig?.projectId && data?.activeConfig?.apiKey) {
        saveCachedRegistry(data);
        return data.activeConfig;
      }
    }
  } catch {
    // Fallback cleanly to local cache or static config
  } finally {
    window.clearTimeout(timeout);
  }

  return getBootstrappedFirebaseConfig();
}

export async function checkRemoteActiveConnectionChanged(
  currentProjectId: string,
  currentDatabaseId: string,
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  try {
    const res = await fetch('/api/firebase-connections', {
      method: 'GET',
      headers: {Accept: 'application/json'},
      cache: 'no-store',
    });
    if (!res.ok) return false;
    const data = (await res.json()) as FirebaseConnectionsRegistry;
    if (!data?.activeConfig?.projectId) return false;
    const nextDbId = data.activeConfig.firestoreDatabaseId || '(default)';
    if (
      data.activeConfig.projectId !== currentProjectId ||
      nextDbId !== (currentDatabaseId || '(default)')
    ) {
      saveCachedRegistry(data);
      return true;
    }
  } catch {
    // Ignore transient network errors
  }
  return false;
}

export async function fetchFirebaseConnections(): Promise<FirebaseConnectionsRegistry> {
  try {
    const res = await fetch('/api/firebase-connections', {
      method: 'GET',
      headers: {Accept: 'application/json'},
      cache: 'no-store',
    });
    if (res.ok) {
      const data = (await res.json()) as FirebaseConnectionsRegistry;
      if (data?.activeConfig && Array.isArray(data.connections)) {
        saveCachedRegistry(data);
        return data;
      }
    }
  } catch {
    // Fallback to cached registry
  }
  return loadCachedRegistry();
}

export async function addFirebaseConnection(
  input: NewFirebaseConnectionInput,
  idToken: string,
  activate = false,
): Promise<FirebaseConnectionsRegistry> {
  const res = await fetch('/api/firebase-connections', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({...input, activate}),
  });

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const payload = (await res.json()) as FirebaseConnectionsRegistry & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(payload.error || 'Failed to save Firebase connection.');
    }
    saveCachedRegistry(payload);
    return payload;
  }

  // Fallback for pure static deployment without Node backend
  if (res.status === 404 || res.status === 405) {
    const current = loadCachedRegistry();
    const now = Date.now();
    const created: FirebaseConnectionProfile = {
      id: `conn_${input.projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${now.toString(36)}`,
      label: input.label.trim() || `Firebase (${input.projectId})`,
      projectId: input.projectId.trim(),
      appId: input.appId.trim(),
      apiKey: input.apiKey.trim(),
      authDomain:
        input.authDomain.trim() || `${input.projectId.trim()}.firebaseapp.com`,
      firestoreDatabaseId: input.firestoreDatabaseId.trim() || '(default)',
      storageBucket: input.storageBucket?.trim() || '',
      messagingSenderId: input.messagingSenderId?.trim() || '',
      measurementId: input.measurementId?.trim() || '',
      createdAt: now,
      updatedAt: now,
    };
    const next: FirebaseConnectionsRegistry = {
      activeId: activate ? created.id : current.activeId,
      activeConfig: activate ? created : current.activeConfig,
      connections: [...current.connections, created],
      updatedAt: now,
    };
    saveCachedRegistry(next);
    return next;
  }

  throw new Error('Failed to save Firebase connection.');
}

export async function activateFirebaseConnection(
  id: string,
  idToken: string,
): Promise<FirebaseConnectionsRegistry> {
  const res = await fetch(
    `/api/firebase-connections/${encodeURIComponent(id)}/activate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    },
  );

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const payload = (await res.json()) as FirebaseConnectionsRegistry & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(
        payload.error || 'Failed to switch active Firebase connection.',
      );
    }
    saveCachedRegistry(payload);
    return payload;
  }

  if (res.status === 404 || res.status === 405) {
    const current = loadCachedRegistry();
    const target = current.connections.find((c) => c.id === id);
    if (!target) {
      throw new Error('Firebase connection not found.');
    }
    const next: FirebaseConnectionsRegistry = {
      activeId: target.id,
      activeConfig: target,
      connections: current.connections,
      updatedAt: Date.now(),
    };
    saveCachedRegistry(next);
    return next;
  }

  throw new Error('Failed to switch active Firebase connection.');
}

export async function deleteFirebaseConnection(
  id: string,
  idToken: string,
): Promise<FirebaseConnectionsRegistry> {
  const res = await fetch(
    `/api/firebase-connections/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    },
  );

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const payload = (await res.json()) as FirebaseConnectionsRegistry & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(
        payload.error || 'Failed to delete Firebase connection.',
      );
    }
    saveCachedRegistry(payload);
    return payload;
  }

  if (res.status === 404 || res.status === 405) {
    const current = loadCachedRegistry();
    if (current.activeId === id) {
      throw new Error('Cannot delete the active Firebase connection.');
    }
    const next: FirebaseConnectionsRegistry = {
      ...current,
      connections: current.connections.filter((c) => c.id !== id),
      updatedAt: Date.now(),
    };
    saveCachedRegistry(next);
    return next;
  }

  throw new Error('Failed to delete Firebase connection.');
}

export async function fetchFirestoreRulesText(): Promise<string> {
  const res = await fetch('/api/firestore-rules', {
    method: 'GET',
    headers: {Accept: 'application/json'},
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error('Could not load firestore.rules from server.');
  }
  const data = (await res.json()) as {rules?: string};
  if (!data.rules) {
    throw new Error('firestore.rules is empty.');
  }
  return data.rules;
}

/**
 * Parses either JSON or a standard Firebase Web SDK snippet:
 * const firebaseConfig = { apiKey: "...", projectId: "...", ... };
 */
export function parseFirebaseConfigSnippet(
  raw: string,
): Partial<NewFirebaseConnectionInput> {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  const pick = (obj: Record<string, unknown>): Partial<NewFirebaseConnectionInput> => {
    const getStr = (k: string) =>
      typeof obj[k] === 'string' ? obj[k].trim() : undefined;
    const projectId = getStr('projectId');
    return {
      label: getStr('label') || (projectId ? `Firebase (${projectId})` : undefined),
      projectId,
      apiKey: getStr('apiKey'),
      authDomain: getStr('authDomain'),
      appId: getStr('appId'),
      firestoreDatabaseId: getStr('firestoreDatabaseId') || '(default)',
      storageBucket: getStr('storageBucket'),
      messagingSenderId: getStr('messagingSenderId'),
      measurementId: getStr('measurementId'),
    };
  };

  try {
    const parsedJson = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsedJson && typeof parsedJson === 'object') {
      return pick(parsedJson);
    }
  } catch {
    // Parse JS object literal syntax via regex field matching
  }

  const extractField = (key: string): string | undefined => {
    const pattern = new RegExp(
      `["']?${key}["']?\\s*:\\s*["'\`]([^"'\`]+)["'\`]`,
      'i',
    );
    const match = trimmed.match(pattern);
    return match?.[1]?.trim();
  };

  const projectId = extractField('projectId');
  return {
    label:
      extractField('label') ||
      (projectId ? `Firebase (${projectId})` : undefined),
    projectId,
    apiKey: extractField('apiKey'),
    authDomain: extractField('authDomain'),
    appId: extractField('appId'),
    firestoreDatabaseId: extractField('firestoreDatabaseId') || '(default)',
    storageBucket: extractField('storageBucket'),
    messagingSenderId: extractField('messagingSenderId'),
    measurementId: extractField('measurementId'),
  };
}

export async function testFirebaseConnection(
  profile: Pick<
    FirebaseConnectionProfile,
    | 'apiKey'
    | 'authDomain'
    | 'projectId'
    | 'storageBucket'
    | 'messagingSenderId'
    | 'appId'
    | 'measurementId'
    | 'firestoreDatabaseId'
  >,
): Promise<ConnectionTestResult> {
  const startedAt = Date.now();
  const appName = `probe_${profile.projectId}_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;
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
    await getDocFromServer(doc(tempDb, 'test', 'connection'));
    return {
      status: 'healthy',
      message: `Connected to "${profile.projectId}" (${dbId}) — Firestore quota & read access healthy.`,
      latencyMs: Date.now() - startedAt,
      testedAt: Date.now(),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    const latencyMs = Date.now() - startedAt;

    if (
      lower.includes('quota exceeded') ||
      lower.includes('resource-exhausted')
    ) {
      return {
        status: 'quota_exceeded',
        message: 'Daily Firestore quota exceeded on this project.',
        latencyMs,
        testedAt: Date.now(),
      };
    }

    if (
      lower.includes('missing or insufficient permissions') ||
      lower.includes('permission-denied')
    ) {
      return {
        status: 'permission_denied',
        message:
          'Firestore reachable, but Security Rules from firestore.rules are not published yet.',
        latencyMs,
        testedAt: Date.now(),
      };
    }

    if (lower.includes('the client is offline') || lower.includes('unavailable')) {
      try {
        const dbId = profile.firestoreDatabaseId?.trim() || '(default)';
        const restRes = await fetch(
          `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(profile.projectId)}/databases/${encodeURIComponent(dbId)}/documents/test/connection?key=${encodeURIComponent(profile.apiKey)}`,
        );
        const restJson = (await restRes.json().catch(() => ({}))) as {
          error?: {status?: string; message?: string};
        };
        const restStatus = restJson.error?.status || '';
        const restMsg = restJson.error?.message || '';
        if (restStatus === 'RESOURCE_EXHAUSTED') {
          return {
            status: 'quota_exceeded',
            message: 'Daily Firestore quota exceeded on this project.',
            latencyMs: Date.now() - startedAt,
            testedAt: Date.now(),
          };
        }
        if (
          restStatus === 'PERMISSION_DENIED' &&
          restMsg.includes('Permission denied on the service')
        ) {
          return {
            status: 'error',
            message: `Firestore Database is not created/enabled yet on "${profile.projectId}". Open Firebase Console → Firestore Database → Create database.`,
            latencyMs: Date.now() - startedAt,
            testedAt: Date.now(),
          };
        }
        if (restStatus === 'PERMISSION_DENIED') {
          return {
            status: 'permission_denied',
            message:
              'Firestore reachable, but Security Rules from firestore.rules are not published yet.',
            latencyMs: Date.now() - startedAt,
            testedAt: Date.now(),
          };
        }
      } catch {
        // Fall through to offline status
      }

      return {
        status: 'offline',
        message:
          'Could not reach Firestore database. Check projectId, firestoreDatabaseId, or network.',
        latencyMs,
        testedAt: Date.now(),
      };
    }

    return {
      status: 'error',
      message: msg,
      latencyMs,
      testedAt: Date.now(),
    };
  } finally {
    await deleteApp(tempApp).catch(() => {});
  }
}

export async function signInWithSavedFirebaseConnection(
  profile: FirebaseConnectionProfile,
): Promise<{user: User; idToken: string}> {
  const appName = `auth_fallback_${profile.projectId}_${Date.now()}`;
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
    const tempAuth = getAuth(tempApp);
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({prompt: 'select_account'});
    const cred = await signInWithPopup(tempAuth, provider);
    const user = cred.user;
    if (
      user.email?.toLowerCase() !== ADMIN_EMAIL.toLowerCase() ||
      user.emailVerified !== true
    ) {
      await signOut(tempAuth).catch(() => {});
      throw new Error(
        `Signed in as ${user.email || 'unknown'}, which is not the authorized admin (${ADMIN_EMAIL}).`,
      );
    }
    const idToken = await user.getIdToken();
    return {user, idToken};
  } finally {
    await deleteApp(tempApp).catch(() => {});
  }
}
