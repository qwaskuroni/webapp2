import type {BrandProfile} from '../types/chat';

let lastAppliedSignature = '';

function renderSquareIcon(
  img: HTMLImageElement,
  size: number,
  paddingRatio = 0,
): string {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return img.src;

  ctx.fillStyle = '#0B0D11';
  ctx.fillRect(0, 0, size, size);

  const pad = Math.round(size * paddingRatio);
  const targetSize = size - pad * 2;
  const iw = img.naturalWidth || targetSize;
  const ih = img.naturalHeight || targetSize;
  const scale = Math.max(targetSize / iw, targetSize / ih);
  const drawW = iw * scale;
  const drawH = ih * scale;
  const dx = pad + (targetSize - drawW) / 2;
  const dy = pad + (targetSize - drawH) / 2;

  ctx.drawImage(img, dx, dy, drawW, drawH);
  return canvas.toDataURL('image/png');
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load app icon image'));
    img.src = src;
  });
}

function upsertHeadLink(
  rel: string,
  href: string,
  extraAttrs?: Record<string, string>,
): void {
  let link = document.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!link) {
    link = document.createElement('link');
    link.rel = rel;
    document.head.appendChild(link);
  }
  link.href = href;
  if (extraAttrs) {
    for (const [k, v] of Object.entries(extraAttrs)) {
      link.setAttribute(k, v);
    }
  }
}

function updateMetaContent(selector: string, content: string): void {
  const meta = document.querySelector<HTMLMetaElement>(selector);
  if (meta) {
    meta.content = content;
  }
}

export function resolveEffectiveAppName(profile: BrandProfile): string {
  return (
    (profile.appName || '').trim() ||
    profile.displayName.trim() ||
    'Messages'
  );
}

/**
 * Synchronizes the page title, iOS apple-touch-icon, and favicon with the admin-configured
 * App Name and Home Screen App Icon while keeping the HTTPS /manifest.webmanifest link intact
 * so Android Chrome always mints a genuine standalone WebAPK.
 */
export async function applyDynamicPwaBranding(
  profile: BrandProfile,
): Promise<void> {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const effectiveAppName = resolveEffectiveAppName(profile);
  const shortName = effectiveAppName.slice(0, 12);
  const iconSrc = (profile.appIconDataUrl || '').trim();
  const ver = profile.updatedAt ? String(profile.updatedAt) : '1';
  const signature = `${effectiveAppName}::${iconSrc}::${ver}`;

  if (signature === lastAppliedSignature) return;
  lastAppliedSignature = signature;

  document.title = effectiveAppName;
  updateMetaContent('meta[name="apple-mobile-web-app-title"]', shortName);
  updateMetaContent('meta[property="og:title"]', effectiveAppName);

  // Always preserve real HTTPS /manifest.webmanifest for Android Chrome WebAPK compatibility
  upsertHeadLink('manifest', `/manifest.webmanifest?v=${encodeURIComponent(ver)}`);

  if (!iconSrc) {
    upsertHeadLink('apple-touch-icon', '/apple-touch-icon.png', {
      sizes: '180x180',
    });
    upsertHeadLink('icon', '/icon.svg', {type: 'image/svg+xml'});
    return;
  }

  try {
    const img = await loadImage(iconSrc);
    const icon180 = renderSquareIcon(img, 180, 0);
    const icon192 = renderSquareIcon(img, 192, 0);

    upsertHeadLink('apple-touch-icon', icon180, {sizes: '180x180'});

    const pngIcons = document.querySelectorAll<HTMLLinkElement>(
      'link[rel="icon"]',
    );
    pngIcons.forEach((node) => {
      node.type = 'image/png';
      node.href = icon192;
    });
    if (pngIcons.length === 0) {
      upsertHeadLink('icon', icon192, {type: 'image/png', sizes: '192x192'});
    }
  } catch {
    // Fallback gracefully to static icons if image decoding fails
  }
}
