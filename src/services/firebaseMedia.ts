import {
  collection,
  doc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  db,
  handleFirestoreError,
} from '../config/firebase';
import {
  deleteMediaBlob,
  getAudioUrl,
  getMediaUrl,
  saveAudioBlob,
  saveMediaBlob,
} from './mediaStorage';

const CHUNK_SIZE = 320_000;

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Failed to encode audio blob'));
        return;
      }
      const commaIdx = reader.result.indexOf(',');
      resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error('Failed to read audio blob'));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], {type: mimeType || 'audio/mpeg'});
}

/**
 * Uploads an audio Blob as bounded Firestore chunk documents (<500KB each)
 * and caches it locally in IndexedDB for instant playback.
 */
export async function uploadAudioToFirestore(
  audioId: string,
  blob: Blob,
  mimeType: string,
): Promise<string> {
  const localUrl = await saveAudioBlob(audioId, blob);
  const base64 = await blobToBase64(blob);
  const totalChunks = Math.max(1, Math.ceil(base64.length / CHUNK_SIZE));

  if (totalChunks > 100) {
    throw new Error('Audio file is too large for Firestore storage.');
  }

  const chunksPath = `audioFiles/${audioId}/chunks`;
  try {
    // Commit in batches of up to 10 chunks
    for (let start = 0; start < totalChunks; start += 10) {
      const batch = writeBatch(db);
      const end = Math.min(totalChunks, start + 10);
      for (let i = start; i < end; i++) {
        const chunkData = base64.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        const chunkRef = doc(db, chunksPath, `chunk_${i}`);
        batch.set(chunkRef, {
          index: i,
          totalChunks,
          mimeType: mimeType || 'audio/mpeg',
          data: chunkData,
          createdAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, chunksPath);
  }

  missingAudioCache.delete(audioId);
  return localUrl;
}

const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const missingAudioCache = new Map<string, number>();
const pendingDownloads = new Map<string, Promise<string | null>>();

/**
 * Resolves an audioId to a playable object URL, fetching chunks from Firestore
 * if not yet cached in local IndexedDB.
 */
export async function resolveFirestoreAudioUrl(
  audioId: string,
  fallbackMimeType = 'audio/mpeg',
): Promise<string | null> {
  const cached = await getAudioUrl(audioId);
  if (cached) return cached;

  const missingAt = missingAudioCache.get(audioId);
  if (missingAt && Date.now() - missingAt < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }

  const existingPromise = pendingDownloads.get(audioId);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | null> => {
    const chunksPath = `audioFiles/${audioId}/chunks`;
    try {
      const q = query(collection(db, chunksPath), orderBy('index', 'asc'));
      const snap = await getDocs(q);
      if (snap.empty) {
        missingAudioCache.set(audioId, Date.now());
        return null;
      }

      let mimeType = fallbackMimeType;
      const parts: string[] = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (typeof d.mimeType === 'string' && d.mimeType) {
          mimeType = d.mimeType;
        }
        if (typeof d.data === 'string') {
          parts.push(d.data);
        }
      });

      if (parts.length === 0) {
        missingAudioCache.set(audioId, Date.now());
        return null;
      }
      missingAudioCache.delete(audioId);
      const blob = base64ToBlob(parts.join(''), mimeType);
      return await saveAudioBlob(audioId, blob);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, chunksPath);
    } finally {
      pendingDownloads.delete(audioId);
    }
  })();

  pendingDownloads.set(audioId, task);
  return task;
}

const missingVideoCache = new Map<string, number>();
const pendingVideoDownloads = new Map<string, Promise<string | null>>();

/**
 * Uploads a welcome/custom video Blob as bounded Firestore chunk documents (<500KB each, max 450 chunks)
 * and caches it locally in IndexedDB for smooth playback.
 */
export async function uploadVideoToFirestore(
  videoId: string,
  blob: Blob,
  mimeType: string,
  onProgress?: (percent: number) => void,
): Promise<string> {
  const localUrl = await saveMediaBlob(videoId, blob);
  const base64 = await blobToBase64(blob);
  const totalChunks = Math.max(1, Math.ceil(base64.length / CHUNK_SIZE));

  if (totalChunks > 450) {
    throw new Error(
      'Video file is too large for Firestore storage (max ~100 MB).',
    );
  }

  const chunksPath = `videoFiles/${videoId}/chunks`;
  try {
    for (let start = 0; start < totalChunks; start += 8) {
      const batch = writeBatch(db);
      const end = Math.min(totalChunks, start + 8);
      for (let i = start; i < end; i++) {
        const chunkData = base64.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        const chunkRef = doc(db, chunksPath, `chunk_${i}`);
        batch.set(chunkRef, {
          index: i,
          totalChunks,
          mimeType: mimeType || 'video/mp4',
          data: chunkData,
          createdAt: serverTimestamp(),
        });
      }
      await batch.commit();
      onProgress?.(Math.min(100, Math.round((end / totalChunks) * 100)));
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, chunksPath);
  }

  missingVideoCache.delete(videoId);
  return localUrl;
}

/**
 * Resolves a videoId to a playable object URL, fetching chunks from Firestore
 * if not yet cached in local IndexedDB.
 */
export async function resolveFirestoreVideoUrl(
  videoId: string,
  fallbackMimeType = 'video/mp4',
): Promise<string | null> {
  const cached = await getMediaUrl(videoId);
  if (cached) return cached;

  const missingAt = missingVideoCache.get(videoId);
  if (missingAt && Date.now() - missingAt < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }

  const existingPromise = pendingVideoDownloads.get(videoId);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | null> => {
    const chunksPath = `videoFiles/${videoId}/chunks`;
    try {
      const q = query(collection(db, chunksPath), orderBy('index', 'asc'));
      const snap = await getDocs(q);
      if (snap.empty) {
        missingVideoCache.set(videoId, Date.now());
        return null;
      }

      let mimeType = fallbackMimeType;
      const parts: string[] = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (typeof d.mimeType === 'string' && d.mimeType) {
          mimeType = d.mimeType;
        }
        if (typeof d.data === 'string') {
          parts.push(d.data);
        }
      });

      if (parts.length === 0) {
        missingVideoCache.set(videoId, Date.now());
        return null;
      }
      missingVideoCache.delete(videoId);
      const blob = base64ToBlob(parts.join(''), mimeType);
      return await saveMediaBlob(videoId, blob);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, chunksPath);
    } finally {
      pendingVideoDownloads.delete(videoId);
    }
  })();

  pendingVideoDownloads.set(videoId, task);
  return task;
}

/**
 * Deletes all Firestore chunks and local cached blob for a videoId.
 */
export async function deleteVideoFromFirestore(videoId: string): Promise<void> {
  const safeId = videoId.trim();
  if (!safeId) return;
  const chunksPath = `videoFiles/${safeId}/chunks`;
  try {
    const snap = await getDocs(collection(db, chunksPath));
    for (let i = 0; i < snap.docs.length; i += 400) {
      const batch = writeBatch(db);
      snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, chunksPath);
  }
  missingVideoCache.set(safeId, Date.now());
  await deleteMediaBlob(safeId);
}

/**
 * Captures a compact JPEG thumbnail frame from a local video URL.
 */
export function captureVideoThumbnail(url: string): Promise<string> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    let settled = false;

    const finish = (dataUrl: string) => {
      if (settled) return;
      settled = true;
      video.removeAttribute('src');
      video.load();
      resolve(dataUrl);
    };

    const captureFrame = () => {
      try {
        const vw = video.videoWidth || 320;
        const vh = video.videoHeight || 240;
        const maxDim = 320;
        const scale = Math.min(1, maxDim / Math.max(vw, vh));
        const width = Math.max(1, Math.round(vw * scale));
        const height = Math.max(1, Math.round(vh * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish('');
          return;
        }
        ctx.drawImage(video, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
        finish(dataUrl.length <= 180_000 ? dataUrl : '');
      } catch {
        finish('');
      }
    };

    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    video.onloadedmetadata = () => {
      const targetTime =
        Number.isFinite(video.duration) && video.duration > 0.6
          ? Math.min(0.8, video.duration * 0.15)
          : 0;
      if (targetTime > 0) {
        video.currentTime = targetTime;
      } else {
        captureFrame();
      }
    };
    video.onseeked = captureFrame;
    video.onloadeddata = () => {
      if (video.currentTime === 0) {
        captureFrame();
      }
    };
    video.onerror = () => finish('');
    window.setTimeout(() => finish(''), 4500);
    video.src = url;
  });
}

/**
 * Compresses an image data URL / file so it fits comfortably within
 * the Firestore document size limit (<= 450KB).
 */
export function compressImageForFirestore(sourceUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const maxDim = 1024;
      let width = img.naturalWidth || 800;
      let height = img.naturalHeight || 800;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(sourceUrl.slice(0, 480_000));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      let result = canvas.toDataURL('image/jpeg', 0.78);
      if (result.length > 480_000) {
        result = canvas.toDataURL('image/jpeg', 0.55);
      }
      resolve(result);
    };
    img.onerror = () => resolve(sourceUrl.slice(0, 480_000));
    img.src = sourceUrl;
  });
}

/**
 * Compresses an admin profile logo/avatar image while keeping crisp detail
 * and transparency (WebP/PNG) within Firestore document limits.
 */
export function compressLogoForFirestore(sourceUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const maxDim = 512;
      let width = img.naturalWidth || 512;
      let height = img.naturalHeight || 512;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(sourceUrl.slice(0, 480_000));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);

      let result = canvas.toDataURL('image/webp', 0.88);
      if (!result.startsWith('data:image/webp') || result.length > 480_000) {
        result = canvas.toDataURL('image/jpeg', 0.82);
      }
      if (result.length > 480_000) {
        result = canvas.toDataURL('image/jpeg', 0.6);
      }
      resolve(result);
    };
    img.onerror = () => resolve(sourceUrl.slice(0, 480_000));
    img.src = sourceUrl;
  });
}

/**
 * Compresses an admin-uploaded Home Screen App Icon into a square PNG
 * suitable for iOS apple-touch-icon and Android PWA manifest icons.
 */
export function compressAppIconPngForFirestore(
  sourceUrl: string,
): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const renderSquarePng = (size: number): string => {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) return sourceUrl.slice(0, 480_000);

        ctx.fillStyle = '#0B0D11';
        ctx.fillRect(0, 0, size, size);

        const iw = img.naturalWidth || size;
        const ih = img.naturalHeight || size;
        const scale = Math.max(size / iw, size / ih);
        const drawW = iw * scale;
        const drawH = ih * scale;
        const dx = (size - drawW) / 2;
        const dy = (size - drawH) / 2;
        ctx.drawImage(img, dx, dy, drawW, drawH);

        return canvas.toDataURL('image/png');
      };

      let result = renderSquarePng(512);
      if (result.length > 460_000) {
        result = renderSquarePng(256);
      }
      if (result.length > 460_000) {
        result = renderSquarePng(192);
      }
      if (result.length > 460_000) {
        result = renderSquarePng(144);
      }
      resolve(result.slice(0, 480_000));
    };
    img.onerror = () => resolve(sourceUrl.slice(0, 480_000));
    img.src = sourceUrl;
  });
}
