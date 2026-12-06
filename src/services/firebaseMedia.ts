import {getAdminIdToken} from '../config/firebase';
import {
  deleteMediaBlob,
  getAudioUrl,
  getMediaUrl,
  saveAudioBlob,
  saveMediaBlob,
} from './mediaStorage';
import {relocateMp4MoovToFront} from '../utils/mp4FastStart';

// 768 KB binary chunks keep every HTTP upload well below PHP post_max_size / Apache limits
const UPLOAD_CHUNK_BYTES = 768 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_APK_BYTES = 150 * 1024 * 1024;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;

const missingAudioCache = new Map<string, number>();
const missingVideoCache = new Map<string, number>();
const pendingAudioProbes = new Map<string, Promise<string | null>>();
const pendingVideoProbes = new Map<string, Promise<string | null>>();
const pendingVideoPrefetches = new Map<string, Promise<string | null>>();
const pendingPrefetchControllers = new Map<string, AbortController>();
let liveCallPriorityActive = false;

export function setLiveVideoCallPriority(active: boolean): void {
  liveCallPriorityActive = active;
  if (active) {
    abortVideoPrefetch();
  }
}

function getHostingMediaUrl(mediaId: string): string {
  return `/api/media/${encodeURIComponent(mediaId)}`;
}

async function buildMediaAuthHeaders(mediaId: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
  };
  if (!mediaId.startsWith('voice_')) {
    const token = await getAdminIdToken();
    if (!token) {
      throw new Error('Please sign in with your admin Google account to upload media.');
    }
    headers.Authorization = `Bearer ${token}`;
    headers['X-Admin-Token'] = token;
  }
  return headers;
}

async function uploadBlobChunksToHosting(
  mediaId: string,
  blob: Blob,
  mimeType: string,
  fileName: string,
  onProgress?: (percent: number) => void,
): Promise<void> {
  const safeId = mediaId.trim();
  if (!safeId) {
    throw new Error('Invalid media identifier.');
  }

  const headers = await buildMediaAuthHeaders(safeId);
  const totalBytes = Math.max(1, blob.size);
  const totalChunks = Math.max(1, Math.ceil(totalBytes / UPLOAD_CHUNK_BYTES));
  if (totalChunks > 220) {
    throw new Error('File exceeds the ~150 MB hosting upload limit.');
  }

  for (let index = 0; index < totalChunks; index++) {
    const start = index * UPLOAD_CHUNK_BYTES;
    const end = Math.min(blob.size, start + UPLOAD_CHUNK_BYTES);
    const slice = blob.slice(start, end);

    const params = new URLSearchParams({
      id: safeId,
      index: String(index),
      totalChunks: String(totalChunks),
      mimeType: mimeType || 'application/octet-stream',
      fileName: fileName || '',
    });

    const res = await fetch(`/api/media/upload-chunk?${params.toString()}`, {
      method: 'POST',
      headers,
      body: slice,
    });

    if (!res.ok) {
      let msg = `Hosting media upload failed (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as {error?: string};
        if (errBody?.error) msg = errBody.error;
      } catch {
        // Use fallback message
      }
      throw new Error(msg);
    }

    onProgress?.(Math.min(100, Math.round(((index + 1) / totalChunks) * 100)));
  }
}

export async function mediaExistsOnHosting(mediaId: string): Promise<boolean> {
  const safeId = mediaId.trim();
  if (!safeId) return false;
  try {
    const res = await fetch(getHostingMediaUrl(safeId), {
      method: 'HEAD',
      cache: 'no-store',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Uploads an audio Blob directly to the hosting server (/api/media/upload-chunk)
 * and caches it locally in IndexedDB for instant playback.
 */
export async function uploadAudioToFirestore(
  audioId: string,
  blob: Blob,
  mimeType: string,
): Promise<string> {
  if (blob.size > MAX_AUDIO_BYTES) {
    throw new Error('Audio file is too large (max 25 MB).');
  }
  const localUrl = await saveAudioBlob(audioId, blob);
  await uploadBlobChunksToHosting(
    audioId,
    blob,
    mimeType || 'audio/mpeg',
    `${audioId}.audio`,
  );
  missingAudioCache.delete(audioId);
  return localUrl;
}

/**
 * Resolves an audioId to a playable URL (IndexedDB cache first, else hosting server).
 */
export async function resolveFirestoreAudioUrl(
  audioId: string,
  _fallbackMimeType = 'audio/mpeg',
): Promise<string | null> {
  const cached = await getAudioUrl(audioId);
  if (cached) return cached;

  const missingAt = missingAudioCache.get(audioId);
  if (missingAt && Date.now() - missingAt < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }

  const existingPromise = pendingAudioProbes.get(audioId);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | null> => {
    try {
      const exists = await mediaExistsOnHosting(audioId);
      if (!exists) {
        missingAudioCache.set(audioId, Date.now());
        return null;
      }
      missingAudioCache.delete(audioId);
      return getHostingMediaUrl(audioId);
    } catch {
      return null;
    } finally {
      pendingAudioProbes.delete(audioId);
    }
  })();

  pendingAudioProbes.set(audioId, task);
  return task;
}

/**
 * Uploads a welcome/custom video Blob to the hosting server in 768 KB binary chunks
 * and caches it locally in IndexedDB for smooth previewing.
 */
export async function uploadVideoToFirestore(
  videoId: string,
  blob: Blob,
  mimeType: string,
  onProgress?: (percent: number) => void,
): Promise<string> {
  if (blob.size > MAX_VIDEO_BYTES) {
    throw new Error(
      'Video file is too large for hosting storage (max ~100 MB).',
    );
  }
  const optimizedBlob = await relocateMp4MoovToFront(blob, mimeType);
  const localUrl = await saveMediaBlob(videoId, optimizedBlob);
  await uploadBlobChunksToHosting(
    videoId,
    optimizedBlob,
    mimeType || 'video/mp4',
    `${videoId}.mp4`,
    onProgress,
  );
  missingVideoCache.delete(videoId);
  return localUrl;
}

/**
 * Validates and uploads an Android .apk package directly to hosting storage in
 * 768 KB chunks for customer download.
 */
export async function uploadApkToHosting(
  apkId: string,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<{fileId: string; fileName: string; sizeBytes: number}> {
  const safeId = apkId.trim();
  if (!/^apk_[a-zA-Z0-9_-]{6,120}$/.test(safeId)) {
    throw new Error('Invalid APK file identifier.');
  }
  const rawName = (file.name || 'app-release.apk').trim();
  if (!rawName.toLowerCase().endsWith('.apk')) {
    throw new Error('Please choose a valid .apk file.');
  }
  if (file.size <= 4) {
    throw new Error('Selected APK file is empty or unreadable.');
  }
  if (file.size > MAX_APK_BYTES) {
    throw new Error('APK file is too large for hosting storage (max 150 MB).');
  }

  const headerBytes = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZipApk =
    headerBytes.length >= 4 &&
    headerBytes[0] === 0x50 &&
    headerBytes[1] === 0x4b &&
    headerBytes[2] === 0x03 &&
    headerBytes[3] === 0x04;
  if (!isZipApk) {
    throw new Error(
      'Invalid APK file signature. Please upload a valid compiled Android .apk file.',
    );
  }

  await uploadBlobChunksToHosting(
    safeId,
    file,
    'application/vnd.android.package-archive',
    rawName,
    onProgress,
  );

  return {
    fileId: safeId,
    fileName: rawName,
    sizeBytes: file.size,
  };
}

/**
 * Resolves a videoId to a playable URL (IndexedDB cache first, else HTTP Range
 * streaming URL on the hosting server).
 */
export async function resolveFirestoreVideoUrl(
  videoId: string,
  _fallbackMimeType = 'video/mp4',
): Promise<string | null> {
  const cached = await getMediaUrl(videoId);
  if (cached) return cached;

  const missingAt = missingVideoCache.get(videoId);
  if (missingAt && Date.now() - missingAt < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }

  const existingPromise = pendingVideoProbes.get(videoId);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | null> => {
    try {
      const exists = await mediaExistsOnHosting(videoId);
      if (!exists) {
        missingVideoCache.set(videoId, Date.now());
        return null;
      }
      missingVideoCache.delete(videoId);
      return getHostingMediaUrl(videoId);
    } catch {
      return null;
    } finally {
      pendingVideoProbes.delete(videoId);
    }
  })();

  pendingVideoProbes.set(videoId, task);
  return task;
}

/**
 * Cancels an in-flight background video prefetch so 100% of mobile bandwidth
 * and server Range connections go immediately to an active live video call.
 */
export function abortVideoPrefetch(videoId?: string): void {
  if (videoId) {
    const safeId = videoId.trim();
    const controller = pendingPrefetchControllers.get(safeId);
    if (controller) {
      controller.abort();
      pendingPrefetchControllers.delete(safeId);
    }
    return;
  }
  for (const [id, controller] of pendingPrefetchControllers.entries()) {
    controller.abort();
    pendingPrefetchControllers.delete(id);
  }
}

/**
 * Downloads and stores the call video blob in IndexedDB ahead of time so
 * when the customer answers/receives a call, playback starts in 0ms without
 * network buffering delay.
 */
export async function prefetchVideoForInstantPlayback(
  videoId: string,
): Promise<string | null> {
  const safeId = videoId.trim();
  if (!safeId) return null;

  const cached = await getMediaUrl(safeId);
  if (cached) return cached;

  if (liveCallPriorityActive) {
    return null;
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null;
  }

  const missingAt = missingVideoCache.get(safeId);
  if (missingAt && Date.now() - missingAt < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }

  const existing = pendingVideoPrefetches.get(safeId);
  if (existing) return existing;

  const controller = new AbortController();
  pendingPrefetchControllers.set(safeId, controller);

  const task = (async (): Promise<string | null> => {
    try {
      const res = await fetch(getHostingMediaUrl(safeId), {
        method: 'GET',
        cache: 'force-cache',
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 404) {
          missingVideoCache.set(safeId, Date.now());
        }
        return null;
      }
      const blob = await res.blob();
      if (controller.signal.aborted || blob.size <= 0 || blob.size > MAX_VIDEO_BYTES) {
        return null;
      }
      missingVideoCache.delete(safeId);
      return await saveMediaBlob(safeId, blob);
    } catch {
      return null;
    } finally {
      if (pendingPrefetchControllers.get(safeId) === controller) {
        pendingPrefetchControllers.delete(safeId);
      }
      pendingVideoPrefetches.delete(safeId);
    }
  })();

  pendingVideoPrefetches.set(safeId, task);
  return task;
}

/**
 * Resolves a call video URL without blocking on a separate HEAD round-trip:
 * returns the local IndexedDB blob URL if prefetched, otherwise returns the
 * direct Range-streaming URL immediately while prefetching in background.
 */
export async function resolveVideoUrlFast(
  videoId: string,
  options?: {prefetchInBackground?: boolean},
): Promise<string | null> {
  const safeId = videoId.trim();
  if (!safeId) return null;

  const cached = await getMediaUrl(safeId);
  if (cached) return cached;

  if (options?.prefetchInBackground !== false) {
    void prefetchVideoForInstantPlayback(safeId);
  }
  return getHostingMediaUrl(safeId);
}

/**
 * Deletes the video file from hosting storage and clears its local cached blob.
 */
export async function deleteVideoFromFirestore(videoId: string): Promise<void> {
  const safeId = videoId.trim();
  if (!safeId) return;
  const token = await getAdminIdToken();
  if (!token) {
    throw new Error('Admin sign-in required to delete hosted media.');
  }
  const res = await fetch(`/api/admin/media/${encodeURIComponent(safeId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Admin-Token': token,
    },
  });
  if (!res.ok) {
    let msg = `Failed to delete video (HTTP ${res.status})`;
    try {
      const errBody = (await res.json()) as {error?: string};
      if (errBody?.error) msg = errBody.error;
    } catch {
      // Ignore parse error
    }
    throw new Error(msg);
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
 * Compresses an image data URL / file so chats load swiftly and stay lightweight.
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
 * and transparency (WebP/PNG).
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
