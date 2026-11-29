const FIREBASE_PROJECT_ID = 'wrbapp-d935d';
const FIRESTORE_DATABASE_ID = '(default)';

const BRANDING_REST_URL = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents/settings/branding`;

interface EdgeContext {
  next: () => Promise<Response>;
}

interface FirestoreBrandingFields {
  displayName?: {stringValue?: string};
  appName?: {stringValue?: string};
  appIconDataUrl?: {stringValue?: string};
}

async function fetchBrandingFields(): Promise<FirestoreBrandingFields | null> {
  try {
    const res = await fetch(BRANDING_REST_URL, {
      headers: {Accept: 'application/json'},
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {fields?: FirestoreBrandingFields};
    return json.fields ?? null;
  } catch {
    return null;
  }
}

function decodePngDataUrl(dataUrl: string): Uint8Array | null {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) return null;
  const base64 = dataUrl.slice(prefix.length);
  if (!base64) return null;

  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export default async function pwaBrandingEdgeHandler(
  request: Request,
  context: EdgeContext,
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  const fields = await fetchBrandingFields();
  if (!fields) {
    return context.next();
  }

  if (pathname === '/manifest.webmanifest') {
    const rawAppName =
      fields.appName?.stringValue?.trim() ||
      fields.displayName?.stringValue?.trim() ||
      'Messages';
    const shortName = rawAppName.slice(0, 12);

    const manifest = {
      id: '/',
      name: rawAppName,
      short_name: shortName,
      description: 'A modern, mobile-first single-page messaging interface.',
      theme_color: '#0B0D11',
      background_color: '#0B0D11',
      display: 'standalone',
      display_override: ['standalone', 'minimal-ui'],
      orientation: 'portrait-primary',
      prefer_related_applications: false,
      start_url: '/',
      scope: '/',
      icons: [
        {
          src: '/pwa-192x192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: '/pwa-512x512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: '/pwa-maskable-512x512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ],
    };

    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'public, max-age=0, must-revalidate',
      },
    });
  }

  if (
    pathname === '/pwa-192x192.png' ||
    pathname === '/pwa-512x512.png' ||
    pathname === '/pwa-maskable-512x512.png' ||
    pathname === '/apple-touch-icon.png'
  ) {
    const rawIcon = fields.appIconDataUrl?.stringValue?.trim() || '';
    const pngBytes = rawIcon ? decodePngDataUrl(rawIcon) : null;
    if (!pngBytes) {
      return context.next();
    }

    const bufferCopy = new Uint8Array(pngBytes.byteLength);
    bufferCopy.set(pngBytes);

    return new Response(bufferCopy.buffer, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=300, must-revalidate',
      },
    });
  }

  return context.next();
}
