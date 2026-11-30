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
import firestoreRulesRaw from '../../firestore.rules?raw';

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

function isJsonResponse(res: Response): boolean {
  const contentType = res.headers.get('content-type') || '';
  return contentType.toLowerCase().includes('application/json');
}

export async function hasRemoteConnectionsApi(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch('/api/firebase-connections', {
      method: 'GET',
      headers: {Accept: 'application/json'},
      cache: 'no-store',
      signal: controller.signal,
    });
    return res.ok && isJsonResponse(res);
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeout);
  }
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
    if (res.ok && isJsonResponse(res)) {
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

let remoteApiUnavailable = false;

export async function checkRemoteActiveConnectionChanged(
  currentProjectId: string,
  currentDatabaseId: string,
): Promise<boolean> {
  if (typeof window === 'undefined' || remoteApiUnavailable) return false;
  try {
    const res = await fetch('/api/firebase-connections', {
      method: 'GET',
      headers: {Accept: 'application/json'},
      cache: 'no-store',
    });
    if (!res.ok || !isJsonResponse(res)) {
      remoteApiUnavailable = true;
      return false;
    }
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
    if (res.ok && isJsonResponse(res)) {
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

function saveConnectionLocally(
  input: NewFirebaseConnectionInput,
  activate: boolean,
): FirebaseConnectionsRegistry {
  const current = loadCachedRegistry();
  const now = Date.now();
  const projectId = input.projectId.trim();
  const dbId = input.firestoreDatabaseId.trim() || '(default)';
  const existingIdx = current.connections.findIndex(
    (c) =>
      c.projectId === projectId &&
      (c.firestoreDatabaseId || '(default)') === dbId,
  );

  const savedProfile: FirebaseConnectionProfile = {
    id:
      existingIdx >= 0
        ? current.connections[existingIdx].id
        : `conn_${projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${now.toString(36)}`,
    label: input.label.trim() || `Firebase (${projectId})`,
    projectId,
    appId: input.appId.trim(),
    apiKey: input.apiKey.trim(),
    authDomain: input.authDomain.trim() || `${projectId}.firebaseapp.com`,
    firestoreDatabaseId: dbId,
    storageBucket: input.storageBucket?.trim() || '',
    messagingSenderId: input.messagingSenderId?.trim() || '',
    measurementId: input.measurementId?.trim() || '',
    createdAt:
      existingIdx >= 0 ? current.connections[existingIdx].createdAt : now,
    updatedAt: now,
  };

  const nextConnections =
    existingIdx >= 0
      ? current.connections.map((c, idx) =>
          idx === existingIdx ? savedProfile : c,
        )
      : [...current.connections, savedProfile];

  const next: FirebaseConnectionsRegistry = {
    activeId: activate ? savedProfile.id : current.activeId,
    activeConfig: activate ? savedProfile : current.activeConfig,
    connections: nextConnections,
    updatedAt: now,
  };
  saveCachedRegistry(next);
  return next;
}

export async function addFirebaseConnection(
  input: NewFirebaseConnectionInput,
  idToken: string,
  activate = false,
): Promise<FirebaseConnectionsRegistry> {
  let res: Response | null = null;
  try {
    res = await fetch('/api/firebase-connections', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({...input, activate}),
    });
  } catch {
    return saveConnectionLocally(input, activate);
  }

  if (isJsonResponse(res)) {
    const payload = (await res.json()) as FirebaseConnectionsRegistry & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(payload.error || 'Failed to save Firebase connection.');
    }
    saveCachedRegistry(payload);
    return payload;
  }

  // Fallback for static deployments (e.g., Netlify SPA redirect returning 200 text/html, or 404/405)
  return saveConnectionLocally(input, activate);
}

function activateConnectionLocally(
  id: string,
  fallbackProfile?: FirebaseConnectionProfile,
): FirebaseConnectionsRegistry {
  const current = loadCachedRegistry();
  let target = current.connections.find((c) => c.id === id);
  let nextConnections = current.connections;

  if (!target && fallbackProfile) {
    target = fallbackProfile;
    nextConnections = [...current.connections, fallbackProfile];
  }

  if (!target) {
    throw new Error('Firebase connection not found.');
  }

  const next: FirebaseConnectionsRegistry = {
    activeId: target.id,
    activeConfig: target,
    connections: nextConnections,
    updatedAt: Date.now(),
  };
  saveCachedRegistry(next);
  return next;
}

export async function activateFirebaseConnection(
  id: string,
  idToken: string,
  fallbackProfile?: FirebaseConnectionProfile,
): Promise<FirebaseConnectionsRegistry> {
  let res: Response | null = null;
  try {
    res = await fetch(
      `/api/firebase-connections/${encodeURIComponent(id)}/activate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      },
    );
  } catch {
    return activateConnectionLocally(id, fallbackProfile);
  }

  if (isJsonResponse(res)) {
    const payload = (await res.json()) as FirebaseConnectionsRegistry & {
      error?: string;
    };
    if (res.status === 404 && fallbackProfile) {
      return addFirebaseConnection(fallbackProfile, idToken, true);
    }
    if (!res.ok) {
      throw new Error(
        payload.error || 'Failed to switch active Firebase connection.',
      );
    }
    saveCachedRegistry(payload);
    return payload;
  }

  // Fallback for static deployments (e.g., Netlify SPA redirect returning 200 text/html, or 404/405)
  return activateConnectionLocally(id, fallbackProfile);
}

function deleteConnectionLocally(id: string): FirebaseConnectionsRegistry {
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

export async function deleteFirebaseConnection(
  id: string,
  idToken: string,
): Promise<FirebaseConnectionsRegistry> {
  let res: Response | null = null;
  try {
    res = await fetch(
      `/api/firebase-connections/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      },
    );
  } catch {
    return deleteConnectionLocally(id);
  }

  if (isJsonResponse(res)) {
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

  return deleteConnectionLocally(id);
}

export async function fetchFirestoreRulesText(): Promise<string> {
  try {
    const res = await fetch('/api/firestore-rules', {
      method: 'GET',
      headers: {Accept: 'application/json'},
      cache: 'no-store',
    });
    if (res.ok && isJsonResponse(res)) {
      const data = (await res.json()) as {rules?: string};
      if (data.rules) {
        return data.rules;
      }
    }
  } catch {
    // Fallback to bundled firestore.rules text on static hosting
  }
  if (firestoreRulesRaw) {
    return firestoreRulesRaw;
  }
  throw new Error('Could not load firestore.rules.');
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
