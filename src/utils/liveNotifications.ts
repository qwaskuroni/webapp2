import type {BrandProfile, ChatMessage} from '../types/chat';

export type NotificationPermissionState =
  | 'granted'
  | 'denied'
  | 'default'
  | 'unsupported';

const DEFAULT_FALLBACK_ICON = '/pwa-192x192.png';

let sharedAudioContext: AudioContext | null = null;
let lastSoundPlayedAt = 0;

function getAudioContextClass(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as {webkitAudioContext?: typeof AudioContext})
      .webkitAudioContext ||
    null
  );
}

function getOrCreateAudioContext(): AudioContext | null {
  const AudioCtx = getAudioContextClass();
  if (!AudioCtx) return null;
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    try {
      sharedAudioContext = new AudioCtx();
    } catch {
      return null;
    }
  }
  return sharedAudioContext;
}

export function unlockNotificationAudio(): void {
  const ctx = getOrCreateAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
}

/**
 * Plays a crisp two-tone WhatsApp/imo-style incoming message notification chime.
 */
export function playIncomingNotificationSound(): void {
  if (typeof window === 'undefined') return;
  const nowMs = Date.now();
  if (nowMs - lastSoundPlayedAt < 650) return;
  lastSoundPlayedAt = nowMs;

  const ctx = getOrCreateAudioContext();
  if (!ctx) return;

  const playNotes = () => {
    try {
      const start = ctx.currentTime + 0.01;

      const scheduleTone = (
        freq: number,
        offsetSec: number,
        durationSec: number,
        peakGain: number,
      ) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start + offsetSec);

        gain.gain.setValueAtTime(0.0001, start + offsetSec);
        gain.gain.exponentialRampToValueAtTime(
          peakGain,
          start + offsetSec + 0.015,
        );
        gain.gain.exponentialRampToValueAtTime(
          0.0001,
          start + offsetSec + durationSec,
        );

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start + offsetSec);
        osc.stop(start + offsetSec + durationSec + 0.02);
      };

      // Pleasant rising double-chime (G5 -> C6)
      scheduleTone(783.99, 0, 0.14, 0.16);
      scheduleTone(1046.5, 0.1, 0.24, 0.18);
    } catch {
      // Ignore audio scheduling errors
    }
  };

  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(playNotes)
      .catch(() => {});
  } else {
    playNotes();
  }

  try {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate([90, 45, 90]);
    }
  } catch {
    // Ignore vibration errors
  }
}

export function getNotificationPermissionState(): NotificationPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  try {
    const perm = window.Notification.permission;
    if (perm === 'granted' || perm === 'denied' || perm === 'default') {
      return perm;
    }
    return 'default';
  } catch {
    return 'unsupported';
  }
}

export interface NotificationDiagnostics {
  supported: boolean;
  secureContext: boolean;
  inIframe: boolean;
  permission: NotificationPermissionState;
  userActivationActive: boolean;
}

export function isInIframeContext(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function isUserActivationActive(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = (
    navigator as Navigator & {
      userActivation?: {isActive?: boolean; hasBeenActive?: boolean};
    }
  ).userActivation;
  if (!ua) return true;
  return Boolean(ua.isActive);
}

export function getNotificationDiagnostics(): NotificationDiagnostics {
  return {
    supported: typeof window !== 'undefined' && 'Notification' in window,
    secureContext: typeof window !== 'undefined' ? window.isSecureContext : false,
    inIframe: isInIframeContext(),
    permission: getNotificationPermissionState(),
    userActivationActive: isUserActivationActive(),
  };
}

export function logNotificationDiagnosticsOnLoad(): NotificationDiagnostics {
  const diag = getNotificationDiagnostics();
  console.info('[LiveNotifications] Environment check:', diag);

  if (!diag.supported) {
    console.warn(
      '[LiveNotifications] Notification API is not supported in this browser (on iOS Safari, the app must be added to Home Screen first).',
    );
  } else if (!diag.secureContext) {
    console.warn(
      '[LiveNotifications] Notification permission requires a secure HTTPS origin.',
    );
  } else if (diag.inIframe) {
    console.warn(
      '[LiveNotifications] Running inside an iframe. Browsers block Notification.requestPermission() inside cross-origin iframes; open the direct app URL in a browser tab.',
    );
  } else if (diag.permission === 'denied') {
    console.warn(
      '[LiveNotifications] Notification permission is currently "denied" in browser site settings.',
    );
  } else if (diag.permission === 'default') {
    console.info(
      '[LiveNotifications] Permission is "default". Waiting for explicit user interaction before invoking Notification.requestPermission().',
    );
  }

  return diag;
}

export async function requestNotificationPermission(
  source = 'user-interaction',
): Promise<NotificationPermissionState> {
  const diag = getNotificationDiagnostics();

  if (!diag.supported) {
    console.warn(
      `[LiveNotifications] Skipping requestPermission (${source}): Notification API unsupported.`,
    );
    return 'unsupported';
  }
  if (!diag.secureContext) {
    console.warn(
      `[LiveNotifications] Skipping requestPermission (${source}): insecure context.`,
    );
    return diag.permission;
  }
  if (!diag.userActivationActive) {
    console.warn(
      `[LiveNotifications] Blocked automatic requestPermission (${source}): navigator.userActivation.isActive is false. Waiting for direct user click/tap.`,
    );
    return diag.permission;
  }
  if (diag.inIframe) {
    console.warn(
      `[LiveNotifications] Attempting requestPermission (${source}) inside an iframe — browser may block the native prompt.`,
    );
  }

  unlockNotificationAudio();
  const startedAt = Date.now();
  console.info(
    `[LiveNotifications] Invoking Notification.requestPermission() from "${source}" (current=${diag.permission})`,
  );

  try {
    let result: NotificationPermission;
    const maybePromise = window.Notification.requestPermission();
    if (maybePromise && typeof maybePromise.then === 'function') {
      result = await maybePromise;
    } else {
      result = await new Promise<NotificationPermission>((resolve) => {
        window.Notification.requestPermission((perm) => resolve(perm));
      });
    }

    const elapsedMs = Date.now() - startedAt;
    if (result === 'granted') {
      console.info(
        `[LiveNotifications] Permission granted (${elapsedMs}ms).`,
      );
    } else if (result === 'denied') {
      console.warn(
        `[LiveNotifications] Permission denied or blocked by browser (${elapsedMs}ms).`,
      );
    } else {
      console.warn(
        `[LiveNotifications] Permission remained "default" after ${elapsedMs}ms — browser may have dismissed or quietly suppressed the prompt.`,
      );
    }

    if (result === 'granted' || result === 'denied' || result === 'default') {
      return result;
    }
    return getNotificationPermissionState();
  } catch (error) {
    console.warn(
      `[LiveNotifications] Notification.requestPermission() threw an error:`,
      error,
    );
    return getNotificationPermissionState();
  }
}

/**
 * Resolves the site's saved brand image for live notifications.
 * Prioritizes the saved Chat Profile Logo, then Home Screen App Icon, then PWA icon.
 */
export function resolveSiteNotificationImage(brandProfile: BrandProfile): string {
  const logo = (brandProfile.logoDataUrl || '').trim();
  if (logo) return logo;
  const appIcon = (brandProfile.appIconDataUrl || '').trim();
  if (appIcon) return appIcon;
  return DEFAULT_FALLBACK_ICON;
}

export function resolveSiteNotificationTitle(
  brandProfile: BrandProfile,
): string {
  return (
    (brandProfile.displayName || '').trim() ||
    (brandProfile.appName || '').trim() ||
    'Messages'
  );
}

export function formatNotificationBody(message: ChatMessage): string {
  const text = (message.text || '').trim();
  if (text) {
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  }
  if (message.audio) {
    const secs = Math.max(1, Math.round(message.audio.durationSec || 1));
    return `Voice message (${secs}s)`;
  }
  if (message.attachments && message.attachments.length > 0) {
    const first = message.attachments[0];
    if (first.kind === 'image') return 'Sent an image';
    return first.name ? `File: ${first.name}` : 'Sent an attachment';
  }
  return 'New message received';
}

export async function showSystemReplyNotification(
  message: ChatMessage,
  brandProfile: BrandProfile,
): Promise<void> {
  if (getNotificationPermissionState() !== 'granted') return;

  const title = resolveSiteNotificationTitle(brandProfile);
  const body = formatNotificationBody(message);
  const savedIcon = resolveSiteNotificationImage(brandProfile);
  const badgeIcon =
    (brandProfile.appIconDataUrl || '').trim() || DEFAULT_FALLBACK_ICON;
  const messageImage = message.attachments?.find(
    (att) => att.kind === 'image' && Boolean(att.url),
  )?.url;

  const baseOptions: NotificationOptions & {
    renotify?: boolean;
    vibrate?: number[];
    image?: string;
  } = {
    body,
    icon: savedIcon,
    badge: badgeIcon,
    tag: `reply_${message.id}`,
    renotify: true,
    vibrate: [120, 60, 120],
    silent: false,
    ...(messageImage ? {image: messageImage} : {}),
  };

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const registration = await navigator.serviceWorker.ready;
      if (registration && typeof registration.showNotification === 'function') {
        try {
          await registration.showNotification(title, baseOptions);
          return;
        } catch {
          // Retry with lightweight static icon if custom data URL fails on platform
          await registration.showNotification(title, {
            body,
            icon: DEFAULT_FALLBACK_ICON,
            badge: DEFAULT_FALLBACK_ICON,
            tag: `reply_${message.id}`,
          });
          return;
        }
      }
    } catch {
      // Fallback to window.Notification below
    }
  }

  try {
    const notification = new window.Notification(title, baseOptions);
    notification.onclick = () => {
      try {
        window.focus();
        notification.close();
      } catch {
        // Ignore focus errors
      }
    };
  } catch {
    try {
      const fallbackNotif = new window.Notification(title, {
        body,
        icon: DEFAULT_FALLBACK_ICON,
        tag: `reply_${message.id}`,
      });
      fallbackNotif.onclick = () => {
        try {
          window.focus();
          fallbackNotif.close();
        } catch {
          // Ignore focus errors
        }
      };
    } catch {
      // System notifications unsupported in current browsing context (e.g. Android without SW)
    }
  }
}
