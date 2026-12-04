import {initializeApp} from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  type User,
} from 'firebase/auth';
import firebaseConfigJson from '../../firebase-applet-config.json';

export const ADMIN_EMAIL = 'waskuroni59@gmail.com';

export const activeFirebaseConfig = {
  apiKey: firebaseConfigJson.apiKey,
  authDomain: firebaseConfigJson.authDomain,
  projectId: firebaseConfigJson.projectId,
  storageBucket: firebaseConfigJson.storageBucket,
  messagingSenderId: firebaseConfigJson.messagingSenderId,
  appId: firebaseConfigJson.appId,
  measurementId: firebaseConfigJson.measurementId,
};

const app = initializeApp({
  apiKey: activeFirebaseConfig.apiKey,
  authDomain: activeFirebaseConfig.authDomain,
  projectId: activeFirebaseConfig.projectId,
  storageBucket: activeFirebaseConfig.storageBucket || undefined,
  messagingSenderId: activeFirebaseConfig.messagingSenderId || undefined,
  appId: activeFirebaseConfig.appId,
  measurementId: activeFirebaseConfig.measurementId || undefined,
});

export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({prompt: 'select_account'});

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      window.setTimeout(() => resolve(undefined), ms);
    }),
  ]);
}

/**
 * Clears cached branding/call/sequence caches and Service Worker HTTP caches,
 * then reloads cleanly from the hosting server.
 * Preserves all customer chat history, session identity, outbox queue, and audio blobs.
 */
export async function performFullSystemRefresh(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  try {
    window.localStorage.removeItem('chat_brand_profile_v1');
    window.localStorage.removeItem('chat_welcome_call_config_v1');
    window.localStorage.removeItem('chat_android_apk_info_v1');
    window.localStorage.removeItem('chat_keyword_replies_hosting_v1');
    window.localStorage.removeItem('chat_video_gallery_hosting_v1');
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (
        k &&
        (k.startsWith('chat_seq_cfg_v1_') ||
          k.startsWith('chat_seq_cfg_hosting_v1_') ||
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

  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('_r', Date.now().toString(36));
  window.location.replace(nextUrl.toString());
}

export function isFirebaseConfigured(): boolean {
  return Boolean(
    activeFirebaseConfig.apiKey &&
      activeFirebaseConfig.projectId &&
      activeFirebaseConfig.appId,
  );
}

export function isAdminUser(user: User | null): boolean {
  if (!user) return false;
  return (
    user.email?.toLowerCase() === ADMIN_EMAIL.toLowerCase() &&
    user.emailVerified === true
  );
}

export async function getAdminIdToken(
  forceRefresh = false,
): Promise<string | null> {
  const user = auth.currentUser;
  if (!user || user.emailVerified !== true) return null;
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}
