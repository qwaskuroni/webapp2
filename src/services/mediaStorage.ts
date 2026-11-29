const DB_NAME = 'chat_media_store_v1';
const STORE_NAME = 'audio_blobs';

const memoryFallback = new Map<string, Blob>();
const objectUrlCache = new Map<string, string>();

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveAudioBlob(id: string, blob: Blob): Promise<string> {
  memoryFallback.set(id, blob);

  const existingUrl = objectUrlCache.get(id);
  if (existingUrl) {
    URL.revokeObjectURL(existingUrl);
  }
  const freshUrl = URL.createObjectURL(blob);
  objectUrlCache.set(id, freshUrl);

  const db = await openDatabase();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(blob, id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    db.close();
  }

  return freshUrl;
}

export async function getAudioUrl(id: string): Promise<string | null> {
  const cached = objectUrlCache.get(id);
  if (cached) return cached;

  const memBlob = memoryFallback.get(id);
  if (memBlob) {
    const url = URL.createObjectURL(memBlob);
    objectUrlCache.set(id, url);
    return url;
  }

  const db = await openDatabase();
  if (!db) return null;

  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        resolve(req.result instanceof Blob ? req.result : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  db.close();

  if (!blob) return null;
  memoryFallback.set(id, blob);
  const url = URL.createObjectURL(blob);
  objectUrlCache.set(id, url);
  return url;
}

export async function getAudioBlob(id: string): Promise<Blob | null> {
  const memBlob = memoryFallback.get(id);
  if (memBlob) return memBlob;

  const db = await openDatabase();
  if (!db) return null;

  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        resolve(req.result instanceof Blob ? req.result : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  db.close();

  if (blob) {
    memoryFallback.set(id, blob);
  }
  return blob;
}

export async function deleteAudioBlob(id: string): Promise<void> {
  memoryFallback.delete(id);
  const existingUrl = objectUrlCache.get(id);
  if (existingUrl) {
    URL.revokeObjectURL(existingUrl);
    objectUrlCache.delete(id);
  }

  const db = await openDatabase();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

export function probeAudioDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const audio = new Audio();
    let settled = false;

    const finish = (secs: number) => {
      if (settled) return;
      settled = true;
      audio.src = '';
      resolve(Math.max(1, Math.round(secs)));
    };

    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        finish(audio.duration);
      } else {
        finish(1);
      }
    };
    audio.onerror = () => finish(1);
    window.setTimeout(() => finish(1), 3000);
    audio.src = url;
  });
}

export function probeVideoDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    let settled = false;

    const finish = (secs: number) => {
      if (settled) return;
      settled = true;
      video.src = '';
      resolve(Math.max(1, Math.round(secs)));
    };

    video.preload = 'metadata';
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        finish(video.duration);
      } else {
        finish(30);
      }
    };
    video.onerror = () => finish(30);
    window.setTimeout(() => finish(30), 4000);
    video.src = url;
  });
}

export const saveMediaBlob = saveAudioBlob;
export const getMediaUrl = getAudioUrl;
export const getMediaBlob = getAudioBlob;
export const deleteMediaBlob = deleteAudioBlob;
