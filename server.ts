import express from 'express';
import type {Request, Response} from 'express';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const HOST = '0.0.0.0';
const DEFAULT_ADMIN_EMAIL = 'waskuroni59@gmail.com';
const FALLBACK_FIREBASE_WEB_API_KEY = 'AIzaSyAB-vZvq4myHSYHX_BFQOGqhmaradmQg4M';
const APPLET_CONFIG_FILE = path.join(__dirname, 'firebase-applet-config.json');

const STORE_DIR = path.join(__dirname, 'data', 'hosting-store');
const ADMIN_AUTH_FILE = path.join(STORE_DIR, 'admin-auth.json');
const APK_CONFIG_FILE = path.join(STORE_DIR, 'apk_config.json');
const MEDIA_DIR = path.join(STORE_DIR, 'media');
const CONV_DIR = path.join(STORE_DIR, 'conversations');
const SEQ_DIR = path.join(STORE_DIR, 'sequences');

const VALID_SEQUENCES = new Set([
  'welcome',
  'secondReply',
  'thirdReply',
  'fourthReply',
  'afterCall',
  'repeatCall',
  'codePrompt',
  'postCodeReply',
]);

const locks = new Map<string, Promise<unknown>>();
const verifiedTokenCache = new Map<string, {email: string; exp: number}>();

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

async function ensureStorageDirs(): Promise<void> {
  await Promise.all([
    fs.mkdir(STORE_DIR, {recursive: true}),
    fs.mkdir(MEDIA_DIR, {recursive: true}),
    fs.mkdir(CONV_DIR, {recursive: true}),
    fs.mkdir(SEQ_DIR, {recursive: true}),
  ]);
}

function isValidId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function isValidSessionId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{16,64}$/.test(id);
}

function sanitizeStr(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}

async function getFirebaseWebApiKey(): Promise<string> {
  try {
    const raw = await fs.readFile(APPLET_CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as {apiKey?: unknown};
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
      return parsed.apiKey.trim();
    }
  } catch {
    // Fallback
  }
  return FALLBACK_FIREBASE_WEB_API_KEY;
}

function extractAdminToken(req: Request): string {
  const xToken = req.headers['x-admin-token'];
  const authHeader = req.headers.authorization;
  const candidates = [
    typeof xToken === 'string' ? xToken : '',
    typeof authHeader === 'string' ? authHeader : '',
  ];
  for (const val of candidates) {
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase().startsWith('bearer ')) {
      return trimmed.slice(7).trim();
    }
    return trimmed;
  }
  return '';
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf-8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 160;
}

function normalizeAdminEmailList(rawList: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (typeof item !== 'string') continue;
      const clean = item.trim().toLowerCase();
      if (!isValidEmail(clean) || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= 5) break;
    }
  }
  return out.length > 0 ? out : [DEFAULT_ADMIN_EMAIL.toLowerCase()];
}

async function getAuthorizedAdminEmails(): Promise<string[]> {
  const saved = await readJsonFile<{adminEmails?: unknown}>(
    ADMIN_AUTH_FILE,
    {},
  );
  return normalizeAdminEmailList(saved?.adminEmails);
}

async function getAppletProjectId(): Promise<string> {
  try {
    const raw = await fs.readFile(APPLET_CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as {projectId?: unknown};
    if (typeof parsed.projectId === 'string' && parsed.projectId.trim()) {
      return parsed.projectId.trim();
    }
  } catch {
    // Fallback
  }
  return 'gen-lang-client-0798809632';
}

async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  const token = extractAdminToken(req);
  if (!token) {
    res.status(401).json({error: 'Missing admin authorization token.'});
    return false;
  }

  const authorizedEmails = await getAuthorizedAdminEmails();
  const nowSec = Math.floor(Date.now() / 1000);
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const cached = verifiedTokenCache.get(tokenHash);
  if (
    cached &&
    cached.exp > nowSec &&
    authorizedEmails.includes(cached.email.toLowerCase())
  ) {
    res.locals.adminEmail = cached.email.toLowerCase();
    return true;
  }

  try {
    const apiKey = await getFirebaseWebApiKey();
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({idToken: token}),
      },
    );
    if (!lookupRes.ok) {
      res.status(401).json({error: 'Invalid or expired admin session. Please sign in again.'});
      return false;
    }
    const json = (await lookupRes.json()) as {
      users?: Array<{email?: string; emailVerified?: boolean}>;
    };
    const user = json.users?.[0];
    const email = (user?.email ?? '').toLowerCase();
    const verified = user?.emailVerified === true;
    if (!authorizedEmails.includes(email) || !verified) {
      res.status(403).json({error: 'Signed-in account is not authorized as admin.'});
      return false;
    }

    const payload = decodeJwtPayload(token);
    const jwtExp = typeof payload?.exp === 'number' ? payload.exp : nowSec + 300;
    const cacheExp = Math.min(jwtExp, nowSec + 300);
    for (const [k, v] of verifiedTokenCache.entries()) {
      if (v.exp <= nowSec) verifiedTokenCache.delete(k);
    }
    verifiedTokenCache.set(tokenHash, {email, exp: cacheExp});
    res.locals.adminEmail = email;
    return true;
  } catch {
    res.status(401).json({error: 'Failed to verify admin Google ID token.'});
    return false;
  }
}

interface ConversationSummary {
  sessionId: string;
  customerLabel: string;
  lastMessageText: string;
  lastSender: 'customer' | 'remote' | 'welcome';
  messageCount: number;
  unreadByAdmin: number;
  welcomeSent: boolean;
  secondReplySent: boolean;
  thirdReplySent: boolean;
  fourthReplySent: boolean;
  welcomeCallUsed: boolean;
  codePromptSent: boolean;
  postCodeReplySent: boolean;
  submittedCode: string;
  codeStatus: 'none' | 'pending' | 'approved' | 'rejected';
  codeSubmittedAt?: number;
  customCallVideoId: string;
  customCallVideoFileName: string;
  customCallVideoMimeType: string;
  customCallDurationMin: number;
  customCallUsed: boolean;
  customCallApprovedAt?: number;
  lastCallType?: 'video' | 'audio';
  lastCallDurationSec?: number;
  lastCallOutcome?: 'completed' | 'missed' | 'cancelled';
  lastCallAt?: number;
  updatedAt: number;
}

interface StoredMessage {
  id: string;
  text: string;
  sender: 'customer' | 'remote';
  rawSender?: string;
  timestamp: number;
  status: 'sent' | 'delivered' | 'seen';
  audio?: {
    storageId: string;
    mimeType: string;
    durationSec: number;
    url: string;
  };
  attachments?: Array<{
    id: string;
    kind: 'image' | 'file';
    name: string;
    mimeType: string;
    size: number;
    url: string;
  }>;
  messageKind?: 'standard' | 'codePrompt' | 'callLog';
  callType?: 'video' | 'audio';
  callDurationSec?: number;
  callOutcome?: 'completed' | 'missed' | 'cancelled';
}

interface StoredConversation {
  summary: ConversationSummary;
  messages: StoredMessage[];
}

function createInitialConversation(sessionId: string): StoredConversation {
  const now = Date.now();
  return {
    summary: {
      sessionId,
      customerLabel: `Customer ${sessionId.slice(-4).toUpperCase()}`,
      lastMessageText: '',
      lastSender: 'customer',
      messageCount: 0,
      unreadByAdmin: 0,
      welcomeSent: false,
      secondReplySent: false,
      thirdReplySent: false,
      fourthReplySent: false,
      welcomeCallUsed: false,
      codePromptSent: false,
      postCodeReplySent: false,
      submittedCode: '',
      codeStatus: 'none',
      customCallVideoId: '',
      customCallVideoFileName: '',
      customCallVideoMimeType: 'video/mp4',
      customCallDurationMin: 0,
      customCallUsed: false,
      updatedAt: now,
    },
    messages: [],
  };
}

function convPath(sessionId: string): string {
  return path.join(CONV_DIR, `${sessionId}.json`);
}

function formatCallSummaryText(
  callType: 'video' | 'audio',
  durationSec: number,
  outcome: 'completed' | 'missed' | 'cancelled',
): string {
  const label = callType === 'video' ? 'Video call' : 'Voice call';
  if (outcome === 'missed') {
    return `Missed ${callType === 'video' ? 'video' : 'voice'} call`;
  }
  if (outcome === 'cancelled' || durationSec <= 0) {
    return `${label} · Cancelled`;
  }
  const safe = Math.max(1, durationSec);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins > 0 && secs > 0) return `${label} · ${mins} min ${secs} sec`;
  if (mins > 0) return `${label} · ${mins} min`;
  return `${label} · ${secs} sec`;
}

async function deleteMediaFiles(mediaId: string): Promise<void> {
  if (!isValidId(mediaId)) return;
  for (const p of [
    path.join(MEDIA_DIR, mediaId),
    path.join(MEDIA_DIR, `${mediaId}.meta.json`),
    path.join(MEDIA_DIR, `${mediaId}.part`),
  ]) {
    await fs.unlink(p).catch(() => {});
  }
}

interface StoredApkConfig {
  enabled: boolean;
  fileId: string;
  fileName: string;
  appName: string;
  version: string;
  releaseNote: string;
  sizeBytes: number;
  downloadCount: number;
  uploadedAt: number;
  updatedAt: number;
}

function sanitizeApkFileName(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  const base = path.basename(str).replace(/[^a-zA-Z0-9._-]/g, '_');
  const cleaned = base.replace(/^_+|_+$/g, '').slice(0, 140);
  if (!cleaned) return 'app-release.apk';
  return cleaned.toLowerCase().endsWith('.apk') ? cleaned : `${cleaned}.apk`;
}

function defaultApkConfig(): StoredApkConfig {
  return {
    enabled: false,
    fileId: '',
    fileName: '',
    appName: '',
    version: '',
    releaseNote: '',
    sizeBytes: 0,
    downloadCount: 0,
    uploadedAt: 0,
    updatedAt: 0,
  };
}

async function verifyApkZipSignature(filePath: string): Promise<boolean> {
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const header = Buffer.alloc(4);
      const {bytesRead} = await handle.read(header, 0, 4, 0);
      return (
        bytesRead >= 4 &&
        header[0] === 0x50 &&
        header[1] === 0x4b &&
        header[2] === 0x03 &&
        header[3] === 0x04
      );
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function readNormalizedApkConfig(): Promise<{
  config: StoredApkConfig;
  fileExists: boolean;
}> {
  const raw = await readJsonFile<Partial<StoredApkConfig>>(
    APK_CONFIG_FILE,
    defaultApkConfig(),
  );
  const fileId = sanitizeStr(raw.fileId, 128);
  let fileExists = false;
  let actualSize = Math.max(0, Math.round(Number(raw.sizeBytes ?? 0) || 0));
  if (fileId && isValidId(fileId)) {
    const st = await fs.stat(path.join(MEDIA_DIR, fileId)).catch(() => null);
    if (st?.isFile()) {
      fileExists = true;
      actualSize = st.size;
    }
  }
  const config: StoredApkConfig = {
    enabled: Boolean(raw.enabled),
    fileId: fileExists ? fileId : '',
    fileName: fileExists ? sanitizeApkFileName(raw.fileName) : '',
    appName: sanitizeStr(raw.appName, 64),
    version: sanitizeStr(raw.version, 32),
    releaseNote: sanitizeStr(raw.releaseNote, 400),
    sizeBytes: fileExists ? actualSize : 0,
    downloadCount: Math.max(0, Math.round(Number(raw.downloadCount ?? 0) || 0)),
    uploadedAt: Math.max(0, Math.round(Number(raw.uploadedAt ?? 0) || 0)),
    updatedAt: Math.max(0, Math.round(Number(raw.updatedAt ?? 0) || 0)),
  };
  return {config, fileExists};
}

async function startServer(): Promise<void> {
  await ensureStorageDirs();

  const app = express();

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    next();
  });

  // 7. Chunked binary media upload (registered BEFORE express.json)
  app.post(
    '/api/media/upload-chunk',
    express.raw({type: '*/*', limit: '2mb'}),
    async (req: Request, res: Response) => {
      try {
        const mediaId = sanitizeStr(
          req.query.id ?? req.headers['x-media-id'],
          128,
        );
        const index = Number(req.query.index ?? req.headers['x-chunk-index'] ?? 0);
        const totalChunks = Number(
          req.query.totalChunks ?? req.headers['x-total-chunks'] ?? 1,
        );
        const mimeType =
          sanitizeStr(req.query.mimeType ?? req.headers['x-mime-type'], 100) ||
          'application/octet-stream';
        const fileName = sanitizeStr(
          req.query.fileName ?? req.headers['x-file-name'],
          200,
        );

        if (!isValidId(mediaId) || mediaId.length < 4) {
          res.status(400).json({error: 'Invalid media ID.'});
          return;
        }
        const isCustomerVoice = /^voice_[a-zA-Z0-9_-]{6,120}$/.test(mediaId);
        if (!isCustomerVoice) {
          if (!(await requireAdmin(req, res))) return;
        }
        if (
          !Number.isInteger(totalChunks) ||
          totalChunks < 1 ||
          totalChunks > 220 ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= totalChunks
        ) {
          res.status(400).json({error: 'Invalid chunk parameters.'});
          return;
        }

        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (mediaId.startsWith('apk_') && index === 0) {
          const isZipApk =
            buf.length >= 4 &&
            buf[0] === 0x50 &&
            buf[1] === 0x4b &&
            buf[2] === 0x03 &&
            buf[3] === 0x04;
          if (!isZipApk) {
            res
              .status(400)
              .json({error: 'Invalid APK file signature. Please upload a valid .apk file.'});
            return;
          }
        }

        const partPath = path.join(MEDIA_DIR, `${mediaId}.part`);
        const finalPath = path.join(MEDIA_DIR, mediaId);

        await withLock(`media_${mediaId}`, async () => {
          if (index === 0) {
            await fs.writeFile(partPath, buf);
          } else {
            await fs.appendFile(partPath, buf);
          }

          if (index === totalChunks - 1) {
            await fs.rename(partPath, finalPath);
            const stat = await fs.stat(finalPath);
            await writeJsonFile(path.join(MEDIA_DIR, `${mediaId}.meta.json`), {
              id: mediaId,
              mimeType,
              fileName,
              sizeBytes: stat.size,
              createdAt: Date.now(),
            });
            res.json({
              ok: true,
              completed: true,
              id: mediaId,
              url: `/api/media/${mediaId}`,
              sizeBytes: stat.size,
            });
            return;
          }

          res.json({ok: true, completed: false, index});
        });
      } catch {
        res.status(500).json({error: 'Failed to store uploaded media chunk.'});
      }
    },
  );

  // Serve & stream media with HTTP Range (206 Partial Content) support
  const handleServeMedia = async (req: Request, res: Response, isHead: boolean) => {
    const mediaId = sanitizeStr(req.params.mediaId, 128);
    if (!isValidId(mediaId)) {
      res.status(400).json({error: 'Invalid media ID.'});
      return;
    }
    const filePath = path.join(MEDIA_DIR, mediaId);
    let stat: fsSync.Stats;
    try {
      stat = await fs.stat(filePath);
      if (!stat.isFile()) {
        res.status(404).json({error: 'Media file not found.'});
        return;
      }
    } catch {
      res.status(404).json({error: 'Media file not found.'});
      return;
    }

    const meta = await readJsonFile<{mimeType?: string}>(
      path.join(MEDIA_DIR, `${mediaId}.meta.json`),
      {},
    );
    const mimeType =
      typeof meta.mimeType === 'string' && meta.mimeType
        ? meta.mimeType
        : 'application/octet-stream';
    const fileSize = stat.size;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    if (fileSize === 0) {
      res.setHeader('Content-Length', '0');
      res.status(200).end();
      return;
    }

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = fileSize - 1;
    let status = 200;

    if (typeof rangeHeader === 'string') {
      const m = /bytes=(\d*)-(\d*)/i.exec(rangeHeader);
      if (m) {
        const reqStart = m[1] !== '' ? Number(m[1]) : null;
        const reqEnd = m[2] !== '' ? Number(m[2]) : null;
        if (reqStart === null && reqEnd !== null) {
          start = Math.max(0, fileSize - reqEnd);
          end = fileSize - 1;
        } else {
          start = reqStart ?? 0;
          end = reqEnd !== null ? Math.min(fileSize - 1, reqEnd) : fileSize - 1;
        }
        if (start > end || start >= fileSize) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          res.status(416).end();
          return;
        }
        status = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      }
    }

    const length = end - start + 1;
    res.setHeader('Content-Length', String(length));
    res.status(status);
    if (isHead) {
      res.end();
      return;
    }

    const stream = fsSync.createReadStream(filePath, {start, end});
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    stream.pipe(res);
  };

  app.get('/api/media/:mediaId', (req, res) => {
    void handleServeMedia(req, res, false);
  });
  app.head('/api/media/:mediaId', (req, res) => {
    void handleServeMedia(req, res, true);
  });

  app.use('/api', express.json({limit: '2mb'}));

  // 1. Storage status
  app.get(['/api/storage-status', '/api/health'], (_req, res) => {
    res.json({
      ok: true,
      backend: 'hosting',
      runtime: 'node',
      retention: 'unlimited',
      autoDelete24h: false,
    });
  });

  // 2. Branding
  app.get('/api/settings/branding', async (_req, res) => {
    const branding = await readJsonFile(path.join(STORE_DIR, 'branding.json'), {
      displayName: '',
      appName: '',
      logoDataUrl: '',
      appIconDataUrl: '',
      updatedAt: Date.now(),
    });
    res.json(branding);
  });

  app.put('/api/admin/settings/branding', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const saved = {
      displayName: sanitizeStr(body.displayName, 64),
      appName: sanitizeStr(body.appName, 64),
      logoDataUrl:
        typeof body.logoDataUrl === 'string' ? body.logoDataUrl.trim() : '',
      appIconDataUrl:
        typeof body.appIconDataUrl === 'string' ? body.appIconDataUrl.trim() : '',
      updatedAt: Date.now(),
    };
    await writeJsonFile(path.join(STORE_DIR, 'branding.json'), saved);
    res.json(saved);
  });

  // 3. Welcome call config
  app.get('/api/settings/welcome-call', async (_req, res) => {
    const cfg = await readJsonFile(path.join(STORE_DIR, 'welcome_call.json'), {
      enabled: true,
      videoId: '',
      videoFileName: '',
      videoMimeType: 'video/mp4',
      videoDurationSec: 0,
      callDurationSec: 30,
      ringDurationSec: 5,
      updatedAt: Date.now(),
    });
    res.json(cfg);
  });

  app.put('/api/admin/settings/welcome-call', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const saved = {
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      videoId: sanitizeStr(body.videoId, 128),
      videoFileName: sanitizeStr(body.videoFileName, 200),
      videoMimeType: sanitizeStr(body.videoMimeType, 100) || 'video/mp4',
      videoDurationSec: Math.max(
        0,
        Math.min(3600, Math.round(Number(body.videoDurationSec ?? 0) || 0)),
      ),
      callDurationSec: Math.max(
        5,
        Math.min(300, Math.round(Number(body.callDurationSec ?? 30) || 30)),
      ),
      ringDurationSec: Math.max(
        1,
        Math.min(30, Math.round(Number(body.ringDurationSec ?? 5) || 5)),
      ),
      updatedAt: Date.now(),
    };
    await writeJsonFile(path.join(STORE_DIR, 'welcome_call.json'), saved);
    res.json(saved);
  });

  // 4. Auto-reply sequences
  app.get('/api/settings/sequences/:key', async (req, res) => {
    const key = sanitizeStr(req.params.key, 64);
    if (!VALID_SEQUENCES.has(key)) {
      res.status(404).json({error: 'Invalid sequence key.'});
      return;
    }
    const seq = await readJsonFile(path.join(SEQ_DIR, `${key}.json`), {
      enabled: true,
      messages: [],
      updatedAt: Date.now(),
    });
    res.json(seq);
  });

  app.put('/api/admin/settings/sequences/:key', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const key = sanitizeStr(req.params.key, 64);
    if (!VALID_SEQUENCES.has(key)) {
      res.status(404).json({error: 'Invalid sequence key.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
    const cleanMsgs: unknown[] = [];

    for (const rawItem of rawMsgs) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const rawId = typeof item.id === 'string' ? item.id.trim() : '';
      const id = isValidId(rawId)
        ? rawId
        : `item_${crypto.randomBytes(6).toString('hex')}`;
      const type = item.type === 'audio' ? 'audio' : 'text';
      const entry: Record<string, unknown> = {
        id,
        type,
        text: typeof item.text === 'string' ? item.text.slice(0, 4000) : '',
      };
      if (type === 'audio' && item.audio && typeof item.audio === 'object') {
        const a = item.audio as Record<string, unknown>;
        entry.audio = {
          storageId: sanitizeStr(a.storageId, 128),
          fileName: sanitizeStr(a.fileName, 200) || 'audio.mp3',
          mimeType: sanitizeStr(a.mimeType, 100) || 'audio/mpeg',
          durationSec: Math.max(
            0,
            Math.min(3600, Math.round(Number(a.durationSec ?? 0) || 0)),
          ),
        };
      }
      cleanMsgs.push(entry);
    }

    const saved = {
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      messages: cleanMsgs,
      updatedAt: Date.now(),
    };
    await writeJsonFile(path.join(SEQ_DIR, `${key}.json`), saved);
    res.json(saved);
  });

  // 5. PWA install analytics
  app.post('/api/pwa-installs', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const installId = sanitizeStr(body.installId, 64);
    if (!isValidSessionId(installId)) {
      res.status(400).json({error: 'Invalid installId.'});
      return;
    }
    const platform =
      body.platform === 'android-chrome' ||
      body.platform === 'ios-safari' ||
      body.platform === 'ios-other'
        ? body.platform
        : 'other';
    const source =
      body.source === 'standalone-launch' ? 'standalone-launch' : 'appinstalled';

    const record = await withLock('pwa_installs', async () => {
      const file = path.join(STORE_DIR, 'pwa_installs.json');
      const all = await readJsonFile<Record<string, Record<string, unknown>>>(
        file,
        {},
      );
      const now = Date.now();
      const existing = all[installId];
      if (existing) {
        if (
          source === 'standalone-launch' &&
          existing.source !== 'standalone-launch'
        ) {
          existing.source = 'standalone-launch';
          existing.platform = platform;
          existing.updatedAt = now;
          all[installId] = existing;
          await writeJsonFile(file, all);
        }
        return all[installId];
      }
      const next = {
        installId,
        platform,
        source,
        createdAt: now,
        updatedAt: now,
      };
      all[installId] = next;
      await writeJsonFile(file, all);
      return next;
    });

    res.json({ok: true, record});
  });

  app.get('/api/admin/pwa-installs', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const all = await readJsonFile<Record<string, {updatedAt?: number}>>(
      path.join(STORE_DIR, 'pwa_installs.json'),
      {},
    );
    const installs = Object.values(all)
      .filter((x) => x && typeof x === 'object')
      .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    res.json({installs});
  });

  // 6. Video gallery
  app.get('/api/admin/video-gallery', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const all = await readJsonFile<Record<string, {updatedAt?: number}>>(
      path.join(STORE_DIR, 'video_gallery.json'),
      {},
    );
    const items = Object.values(all)
      .filter((x) => x && typeof x === 'object')
      .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    res.json({items});
  });

  app.post('/api/admin/video-gallery', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const videoId = sanitizeStr(body.videoId, 128);
    if (!isValidId(videoId)) {
      res.status(400).json({error: 'Invalid videoId.'});
      return;
    }
    const fileName = sanitizeStr(body.fileName, 200) || 'video.mp4';
    const rawTitle = sanitizeStr(body.title, 120);
    const title = (
      rawTitle ||
      fileName.replace(/\.[^.]+$/, '') ||
      'Saved Video'
    ).slice(0, 120);
    const mimeType = sanitizeStr(body.mimeType, 100) || 'video/mp4';
    const durationSec = Math.max(
      0,
      Math.min(3600, Math.round(Number(body.durationSec ?? 0) || 0)),
    );
    const sizeBytes = Math.max(0, Math.round(Number(body.sizeBytes ?? 0) || 0));
    const thumbnailDataUrl =
      typeof body.thumbnailDataUrl === 'string' ? body.thumbnailDataUrl : '';

    const item = await withLock('video_gallery', async () => {
      const file = path.join(STORE_DIR, 'video_gallery.json');
      const all = await readJsonFile<Record<string, Record<string, unknown>>>(
        file,
        {},
      );
      const now = Date.now();
      const prev = all[videoId];
      const next: Record<string, unknown> = {
        videoId,
        title,
        fileName,
        mimeType,
        durationSec,
        sizeBytes,
        createdAt: Number(prev?.createdAt ?? now),
        updatedAt: now,
      };
      if (thumbnailDataUrl) {
        next.thumbnailDataUrl = thumbnailDataUrl;
      } else if (typeof prev?.thumbnailDataUrl === 'string') {
        next.thumbnailDataUrl = prev.thumbnailDataUrl;
      }
      all[videoId] = next;
      await writeJsonFile(file, all);
      return next;
    });

    res.json({item});
  });

  app.patch('/api/admin/video-gallery/:videoId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const videoId = sanitizeStr(req.params.videoId, 128);
    if (!isValidId(videoId)) {
      res.status(400).json({error: 'Invalid videoId.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = sanitizeStr(body.title, 120);
    if (!title) {
      res.status(400).json({error: 'Title is required.'});
      return;
    }

    await withLock('video_gallery', async () => {
      const file = path.join(STORE_DIR, 'video_gallery.json');
      const all = await readJsonFile<Record<string, Record<string, unknown>>>(
        file,
        {},
      );
      if (all[videoId]) {
        all[videoId].title = title;
        all[videoId].updatedAt = Date.now();
        await writeJsonFile(file, all);
      }
    });

    res.json({ok: true});
  });

  app.delete('/api/admin/video-gallery/:videoId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const videoId = sanitizeStr(req.params.videoId, 128);
    if (!isValidId(videoId)) {
      res.status(400).json({error: 'Invalid videoId.'});
      return;
    }

    await withLock('video_gallery', async () => {
      const file = path.join(STORE_DIR, 'video_gallery.json');
      const all = await readJsonFile<Record<string, unknown>>(file, {});
      delete all[videoId];
      await writeJsonFile(file, all);
    });
    await deleteMediaFiles(videoId);
    res.json({ok: true});
  });

  app.delete('/api/admin/media/:mediaId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const mediaId = sanitizeStr(req.params.mediaId, 128);
    if (!isValidId(mediaId)) {
      res.status(400).json({error: 'Invalid media ID.'});
      return;
    }
    await deleteMediaFiles(mediaId);
    res.json({ok: true});
  });

  // 8. Customer conversation & messages (Unlimited retention — NO 24h auto-delete)
  app.get('/api/conversations/:sessionId', async (req, res) => {
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const conv = await readJsonFile<StoredConversation | null>(
      convPath(sessionId),
      null,
    );
    if (!conv?.summary) {
      res.json({conversation: null, messages: []});
      return;
    }
    res.json({
      conversation: conv.summary,
      messages: Array.isArray(conv.messages) ? conv.messages : [],
    });
  });

  app.post('/api/conversations/:sessionId/messages', async (req, res) => {
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sender = body.sender === 'welcome' ? 'welcome' : 'customer';
    const rawMsgId = typeof body.id === 'string' ? body.id.trim() : '';
    const msgId = isValidId(rawMsgId)
      ? rawMsgId
      : `${sender === 'welcome' ? 'wel' : 'msg'}_${crypto.randomBytes(8).toString('hex')}`;
    const text =
      typeof body.text === 'string' ? body.text.slice(0, 4000) : '';
    const timestamp =
      typeof body.timestamp === 'number' && Number.isFinite(body.timestamp)
        ? body.timestamp
        : Date.now();

    const msg: StoredMessage = {
      id: msgId,
      text,
      sender: sender === 'welcome' ? 'remote' : 'customer',
      rawSender: sender,
      timestamp,
      status: 'sent',
    };

    if (body.audio && typeof body.audio === 'object') {
      const a = body.audio as Record<string, unknown>;
      const storageId = sanitizeStr(a.storageId, 128);
      if (storageId && isValidId(storageId)) {
        msg.audio = {
          storageId,
          mimeType: sanitizeStr(a.mimeType, 100) || 'audio/mpeg',
          durationSec: Math.max(
            0,
            Math.min(3600, Math.round(Number(a.durationSec ?? 1) || 1)),
          ),
          url: `/api/media/${storageId}`,
        };
      }
    }

    if (Array.isArray(body.attachments) && body.attachments.length > 0) {
      const first = body.attachments[0] as Record<string, unknown>;
      if (first && typeof first === 'object') {
        const kind = first.kind === 'image' ? 'image' : 'file';
        msg.attachments = [
          {
            id: `${msgId}_att`,
            kind,
            name: sanitizeStr(first.name, 200) || 'Attachment',
            mimeType: sanitizeStr(first.mimeType, 100) || 'application/octet-stream',
            size: Math.max(0, Number(first.size ?? 0) || 0),
            url:
              kind === 'image' && typeof first.url === 'string' ? first.url : '',
          },
        ];
      }
    }

    if (body.messageKind === 'codePrompt') {
      msg.messageKind = 'codePrompt';
    }

    const stageField =
      typeof body.stageField === 'string' ? body.stageField : '';
    const allowedStageFields = new Set([
      'welcomeSent',
      'secondReplySent',
      'thirdReplySent',
      'fourthReplySent',
      'codePromptSent',
      'postCodeReplySent',
    ]);

    let previewText = text.trim();
    if (!previewText && msg.audio) {
      const dur = Math.max(1, msg.audio.durationSec);
      previewText =
        sender === 'welcome'
          ? `Voice message (${dur}s)`
          : `Voice recording (${dur}s)`;
    } else if (!previewText && msg.attachments?.length) {
      previewText = msg.attachments[0].name || 'Attachment';
    }

    const result = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);

      const existing = conv.messages.find((m) => m.id === msg.id);
      if (existing) {
        if (stageField && allowedStageFields.has(stageField)) {
          (conv.summary as unknown as Record<string, unknown>)[stageField] = true;
          conv.summary.updatedAt = Date.now();
          await writeJsonFile(convPath(sessionId), conv);
        }
        return {conversation: conv.summary, message: existing};
      }

      conv.messages.push(msg);
      conv.summary.lastMessageText = previewText.slice(0, 500);
      conv.summary.lastSender = sender;
      conv.summary.messageCount = conv.messages.length;
      if (sender === 'customer') {
        conv.summary.unreadByAdmin = (conv.summary.unreadByAdmin || 0) + 1;
      }
      if (stageField && allowedStageFields.has(stageField)) {
        (conv.summary as unknown as Record<string, unknown>)[stageField] = true;
      }
      if (body.welcomeCallUsed) {
        conv.summary.welcomeCallUsed = true;
      }
      conv.summary.updatedAt = Date.now();
      await writeJsonFile(convPath(sessionId), conv);
      return {conversation: conv.summary, message: msg};
    });

    res.json({ok: true, ...result});
  });

  app.patch(
    '/api/conversations/:sessionId/messages/:messageId/status',
    async (req, res) => {
      const sessionId = sanitizeStr(req.params.sessionId, 64);
      const messageId = sanitizeStr(req.params.messageId, 128);
      if (!isValidSessionId(sessionId) || !isValidId(messageId)) {
        res.status(400).json({error: 'Invalid identifier.'});
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const status =
        body.status === 'delivered' || body.status === 'seen'
          ? body.status
          : 'sent';

      await withLock(`conv_${sessionId}`, async () => {
        const conv = await readJsonFile<StoredConversation | null>(
          convPath(sessionId),
          null,
        );
        if (!conv) return;
        const target = conv.messages.find((m) => m.id === messageId);
        if (target && target.status !== status) {
          target.status = status;
          await writeJsonFile(convPath(sessionId), conv);
        }
      });

      res.json({ok: true});
    },
  );

  app.post('/api/conversations/:sessionId/calls', async (req, res) => {
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const callType = body.callType === 'video' ? 'video' : 'audio';
    const durationSec = Math.max(
      0,
      Math.min(14400, Math.round(Number(body.durationSec ?? 0) || 0)),
    );
    const outcome =
      body.outcome === 'completed' || body.outcome === 'missed'
        ? body.outcome
        : 'cancelled';
    const summaryText = formatCallSummaryText(callType, durationSec, outcome);
    const msgId = `call_${crypto.randomBytes(8).toString('hex')}`;

    const summary = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      const now = Date.now();
      conv.messages.push({
        id: msgId,
        text: summaryText.slice(0, 500),
        sender: 'customer',
        timestamp: now,
        status: 'sent',
        messageKind: 'callLog',
        callType,
        callDurationSec: durationSec,
        callOutcome: outcome,
      });
      conv.summary.lastMessageText = summaryText.slice(0, 500);
      conv.summary.lastSender = 'customer';
      conv.summary.messageCount = conv.messages.length;
      conv.summary.unreadByAdmin = (conv.summary.unreadByAdmin || 0) + 1;
      conv.summary.lastCallType = callType;
      conv.summary.lastCallDurationSec = durationSec;
      conv.summary.lastCallOutcome = outcome;
      conv.summary.lastCallAt = now;
      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return conv.summary;
    });

    res.json({ok: true, conversation: summary});
  });

  app.post('/api/conversations/:sessionId/code', async (req, res) => {
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = sanitizeStr(body.code, 64);
    if (!code) {
      res.status(400).json({error: 'Please enter a valid code number.'});
      return;
    }

    const summary = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      const now = Date.now();
      conv.summary.submittedCode = code;
      conv.summary.codeStatus = 'pending';
      conv.summary.codeSubmittedAt = now;
      conv.summary.lastMessageText = `Code applied: ${code}`.slice(0, 500);
      conv.summary.lastSender = 'customer';
      conv.summary.unreadByAdmin = (conv.summary.unreadByAdmin || 0) + 1;
      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return conv.summary;
    });

    res.json({ok: true, conversation: summary});
  });

  app.post('/api/conversations/:sessionId/stage', async (req, res) => {
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowedFields = [
      'welcomeSent',
      'secondReplySent',
      'thirdReplySent',
      'fourthReplySent',
      'welcomeCallUsed',
      'codePromptSent',
      'postCodeReplySent',
      'customCallUsed',
    ];

    const summary = await withLock(`conv_${sessionId}`, async () => {
      const existing = await readJsonFile<StoredConversation | null>(
        convPath(sessionId),
        null,
      );
      const conv = existing ?? createInitialConversation(sessionId);
      let changed = !existing;
      for (const field of allowedFields) {
        if (body[field]) {
          (conv.summary as unknown as Record<string, unknown>)[field] = true;
          changed = true;
        }
      }
      if (changed) {
        conv.summary.updatedAt = Date.now();
        await writeJsonFile(convPath(sessionId), conv);
      }
      return conv.summary;
    });

    res.json({ok: true, conversation: summary});
  });

  // 9. Admin conversations & replies
  app.get('/api/admin/conversations', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const entries = await fs.readdir(CONV_DIR).catch(() => []);
    const list: ConversationSummary[] = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const d = await readJsonFile<StoredConversation | null>(
        path.join(CONV_DIR, name),
        null,
      );
      if (d?.summary) list.push(d.summary);
    }
    list.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    res.json({conversations: list});
  });

  app.get('/api/admin/conversations/:sessionId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const conv = await readJsonFile<StoredConversation | null>(
      convPath(sessionId),
      null,
    );
    if (!conv) {
      res.json({conversation: null, messages: []});
      return;
    }
    res.json({conversation: conv.summary, messages: conv.messages || []});
  });

  app.delete('/api/admin/conversations/:sessionId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    await withLock(`conv_${sessionId}`, async () => {
      const conv = await readJsonFile<StoredConversation | null>(
        convPath(sessionId),
        null,
      );
      if (conv?.messages) {
        for (const msg of conv.messages) {
          if (msg.audio?.storageId?.startsWith('voice_')) {
            await deleteMediaFiles(msg.audio.storageId);
          }
        }
      }
      await fs.unlink(convPath(sessionId)).catch(() => {});
    });
    res.json({ok: true});
  });

  app.post('/api/admin/conversations/:sessionId/reply', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = sanitizeStr(body.text, 4000);
    const audioInput =
      body.audio && typeof body.audio === 'object'
        ? (body.audio as Record<string, unknown>)
        : null;

    if (!text && !audioInput) {
      res.status(400).json({error: 'Reply text or audio is required.'});
      return;
    }

    const now = Date.now();
    const msgId = `${audioInput ? 'admaud' : 'adm'}_${crypto.randomBytes(8).toString('hex')}`;
    const msg: StoredMessage = {
      id: msgId,
      text: audioInput ? '' : text,
      sender: 'remote',
      timestamp: now,
      status: 'sent',
    };

    let preview = text.slice(0, 500);
    if (audioInput) {
      const storageId = sanitizeStr(audioInput.storageId, 128);
      if (!isValidId(storageId)) {
        res.status(400).json({error: 'Invalid audio storageId.'});
        return;
      }
      const dur = Math.max(
        1,
        Math.min(3600, Math.round(Number(audioInput.durationSec ?? 1) || 1)),
      );
      msg.audio = {
        storageId,
        mimeType: sanitizeStr(audioInput.mimeType, 100) || 'audio/mpeg',
        durationSec: dur,
        url: `/api/media/${storageId}`,
      };
      preview = `Voice message (${dur}s)`;
    }

    const conversation = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      conv.messages.push(msg);
      conv.summary.lastMessageText = preview;
      conv.summary.lastSender = 'remote';
      conv.summary.messageCount = conv.messages.length;
      conv.summary.unreadByAdmin = 0;
      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return conv.summary;
    });

    res.json({ok: true, conversation, message: msg});
  });

  app.post('/api/admin/conversations/:sessionId/read', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    await withLock(`conv_${sessionId}`, async () => {
      const conv = await readJsonFile<StoredConversation | null>(
        convPath(sessionId),
        null,
      );
      if (conv && conv.summary.unreadByAdmin !== 0) {
        conv.summary.unreadByAdmin = 0;
        await writeJsonFile(convPath(sessionId), conv);
      }
    });
    res.json({ok: true});
  });

  app.post('/api/admin/conversations/:sessionId/custom-call', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = sanitizeStr(body.action, 32);
    if (action !== 'approve' && action !== 'reject' && action !== 'revoke') {
      res.status(400).json({error: 'Invalid custom-call action.'});
      return;
    }

    const result = await withLock(`conv_${sessionId}`, async () => {
      const conv = await readJsonFile<StoredConversation | null>(
        convPath(sessionId),
        null,
      );
      if (!conv) return {errorStatus: 404, error: 'Conversation not found.'};

      const now = Date.now();
      if (action === 'approve') {
        const videoId = sanitizeStr(body.videoId, 128);
        if (!isValidId(videoId)) {
          return {
            errorStatus: 400,
            error: 'Selected video is not available on hosting storage.',
          };
        }
        try {
          const stat = await fs.stat(path.join(MEDIA_DIR, videoId));
          if (!stat.isFile()) throw new Error('missing');
        } catch {
          return {
            errorStatus: 400,
            error: 'Selected video is not available on hosting storage.',
          };
        }
        conv.summary.codeStatus = 'approved';
        conv.summary.customCallVideoId = videoId;
        conv.summary.customCallVideoFileName = sanitizeStr(body.videoFileName, 200);
        conv.summary.customCallVideoMimeType =
          sanitizeStr(body.videoMimeType, 100) || 'video/mp4';
        conv.summary.customCallDurationMin = Math.max(
          1,
          Math.min(180, Math.round(Number(body.durationMin ?? 5) || 5)),
        );
        conv.summary.customCallUsed = false;
        conv.summary.postCodeReplySent = false;
        conv.summary.customCallApprovedAt = now;
      } else if (action === 'reject') {
        conv.summary.codeStatus = 'rejected';
      } else if (action === 'revoke') {
        conv.summary.codeStatus = 'none';
        conv.summary.customCallUsed = false;
      }

      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return {conversation: conv.summary};
    });

    if ('errorStatus' in result && result.errorStatus) {
      res.status(result.errorStatus).json({error: result.error});
      return;
    }

    res.json({ok: true, conversation: result.conversation});
  });

  // 10. Hosting Storage Stats
  app.get('/api/admin/storage-stats', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const convFiles = (await fs.readdir(CONV_DIR).catch(() => [])).filter((f) =>
      f.endsWith('.json'),
    );
    let messagesCount = 0;
    let dataBytes = 0;
    for (const file of convFiles) {
      const fp = path.join(CONV_DIR, file);
      const st = await fs.stat(fp).catch(() => null);
      if (st) dataBytes += st.size;
      const d = await readJsonFile<StoredConversation | null>(fp, null);
      if (Array.isArray(d?.messages)) messagesCount += d.messages.length;
    }

    const mediaEntries = await fs.readdir(MEDIA_DIR).catch(() => []);
    let mediaFilesCount = 0;
    let totalMediaBytes = 0;
    for (const entry of mediaEntries) {
      if (entry.endsWith('.meta.json') || entry.endsWith('.part')) continue;
      const st = await fs.stat(path.join(MEDIA_DIR, entry)).catch(() => null);
      if (st?.isFile()) {
        mediaFilesCount += 1;
        totalMediaBytes += st.size;
      }
    }

    const gallery = await readJsonFile<Record<string, unknown>>(
      path.join(STORE_DIR, 'video_gallery.json'),
      {},
    );
    const installs = await readJsonFile<Record<string, unknown>>(
      path.join(STORE_DIR, 'pwa_installs.json'),
      {},
    );

    res.json({
      backend: 'hosting',
      runtime: 'node',
      retention: 'unlimited',
      autoDelete24h: false,
      conversationsCount: convFiles.length,
      messagesCount,
      mediaFilesCount,
      totalMediaBytes,
      totalDataBytes: dataBytes + totalMediaBytes,
      galleryCount: Object.keys(gallery).length,
      installsCount: Object.keys(installs).length,
    });
  });

  // 11. Admin Session Verification & Dynamic Authorized Emails
  app.post('/api/admin/verify-session', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const [adminEmails, projectId] = await Promise.all([
      getAuthorizedAdminEmails(),
      getAppletProjectId(),
    ]);
    res.json({
      ok: true,
      email: String(res.locals.adminEmail || adminEmails[0] || DEFAULT_ADMIN_EMAIL),
      adminEmails,
      projectId,
    });
  });

  app.get('/api/admin/authorized-emails', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const [adminEmails, projectId] = await Promise.all([
      getAuthorizedAdminEmails(),
      getAppletProjectId(),
    ]);
    res.json({
      adminEmails,
      projectId,
    });
  });

  app.put('/api/admin/authorized-emails', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as {adminEmails?: unknown};
    if (!Array.isArray(body.adminEmails)) {
      res.status(400).json({error: 'adminEmails array is required.'});
      return;
    }

    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const item of body.adminEmails) {
      if (typeof item !== 'string') continue;
      const email = item.trim().toLowerCase();
      if (!email) continue;
      if (!isValidEmail(email)) {
        res.status(400).json({error: `Invalid email address: ${item}`});
        return;
      }
      if (!seen.has(email)) {
        seen.add(email);
        cleaned.push(email);
      }
      if (cleaned.length >= 5) break;
    }

    if (cleaned.length === 0) {
      res.status(400).json({error: 'At least one valid admin email is required.'});
      return;
    }

    await withLock('admin_auth', async () => {
      await writeJsonFile(ADMIN_AUTH_FILE, {
        adminEmails: cleaned,
        updatedAt: Date.now(),
      });
    });
    verifiedTokenCache.clear();

    res.json({
      ok: true,
      adminEmails: cleaned,
    });
  });

  // 12. Android App (.apk) Upload Management & Customer Auto-Download
  app.get('/api/apk/info', async (_req, res) => {
    const {config, fileExists} = await readNormalizedApkConfig();
    const available = Boolean(config.enabled && fileExists && config.fileId);
    res.json({
      available,
      enabled: config.enabled,
      fileId: available ? config.fileId : '',
      fileName: available ? config.fileName : '',
      appName: config.appName,
      version: available ? config.version : '',
      releaseNote: available ? config.releaseNote : '',
      sizeBytes: available ? config.sizeBytes : 0,
      downloadCount: config.downloadCount,
      uploadedAt: available ? config.uploadedAt : 0,
      updatedAt: config.updatedAt,
      downloadUrl: available ? `/api/apk/download?v=${config.updatedAt || config.uploadedAt || 1}` : '',
    });
  });

  const handleServeApk = async (req: Request, res: Response, isHead: boolean) => {
    const {config, fileExists} = await readNormalizedApkConfig();
    if (!config.enabled || !fileExists || !config.fileId) {
      res.status(404).json({error: 'Android APK is not currently available.'});
      return;
    }

    const filePath = path.join(MEDIA_DIR, config.fileId);
    let stat: fsSync.Stats;
    try {
      stat = await fs.stat(filePath);
      if (!stat.isFile()) {
        res.status(404).json({error: 'Android APK file not found.'});
        return;
      }
    } catch {
      res.status(404).json({error: 'Android APK file not found.'});
      return;
    }

    const safeName = sanitizeApkFileName(config.fileName);
    const fileSize = stat.size;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

    if (fileSize === 0) {
      res.setHeader('Content-Length', '0');
      res.status(200).end();
      return;
    }

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = fileSize - 1;
    let status = 200;

    if (typeof rangeHeader === 'string') {
      const m = /bytes=(\d*)-(\d*)/i.exec(rangeHeader);
      if (m) {
        const reqStart = m[1] !== '' ? Number(m[1]) : null;
        const reqEnd = m[2] !== '' ? Number(m[2]) : null;
        if (reqStart === null && reqEnd !== null) {
          start = Math.max(0, fileSize - reqEnd);
          end = fileSize - 1;
        } else {
          start = reqStart ?? 0;
          end = reqEnd !== null ? Math.min(fileSize - 1, reqEnd) : fileSize - 1;
        }
        if (start > end || start >= fileSize) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          res.status(416).end();
          return;
        }
        status = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      }
    }

    const length = end - start + 1;
    if (!isHead && start === 0 && (length > 1024 || fileSize <= 1024)) {
      void withLock('apk_config', async () => {
        const current = await readJsonFile<Partial<StoredApkConfig>>(
          APK_CONFIG_FILE,
          defaultApkConfig(),
        );
        if (current.fileId === config.fileId) {
          await writeJsonFile(APK_CONFIG_FILE, {
            ...current,
            downloadCount: Math.max(0, Math.round(Number(current.downloadCount ?? 0) || 0)) + 1,
          });
        }
      });
    }

    res.setHeader('Content-Length', String(length));
    res.status(status);
    if (isHead) {
      res.end();
      return;
    }

    const stream = fsSync.createReadStream(filePath, {start, end});
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    stream.pipe(res);
  };

  app.get('/api/apk/download', (req, res) => {
    void handleServeApk(req, res, false);
  });
  app.head('/api/apk/download', (req, res) => {
    void handleServeApk(req, res, true);
  });

  app.get('/api/admin/apk', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const {config, fileExists} = await readNormalizedApkConfig();
    const available = Boolean(config.enabled && fileExists && config.fileId);
    res.json({
      available,
      ...config,
      downloadUrl: available ? `/api/apk/download?v=${config.updatedAt || config.uploadedAt || 1}` : '',
    });
  });

  app.put('/api/admin/apk', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const nextFileId = sanitizeStr(body.fileId, 128);
    let actualSize = 0;

    if (nextFileId) {
      if (!/^apk_[a-zA-Z0-9_-]{6,120}$/.test(nextFileId)) {
        res.status(400).json({error: 'Invalid APK file identifier.'});
        return;
      }
      const fp = path.join(MEDIA_DIR, nextFileId);
      const st = await fs.stat(fp).catch(() => null);
      if (!st?.isFile()) {
        res.status(400).json({error: 'Uploaded APK file was not found on hosting storage.'});
        return;
      }
      if (!(await verifyApkZipSignature(fp))) {
        await deleteMediaFiles(nextFileId);
        res.status(400).json({error: 'Uploaded file is not a valid Android .apk package.'});
        return;
      }
      actualSize = st.size;
    }

    const result = await withLock('apk_config', async () => {
      const prev = await readJsonFile<Partial<StoredApkConfig>>(
        APK_CONFIG_FILE,
        defaultApkConfig(),
      );
      const now = Date.now();
      const prevFileId = sanitizeStr(prev.fileId, 128);
      const fileChanged = Boolean(nextFileId && nextFileId !== prevFileId);

      const saved: StoredApkConfig = {
        enabled: nextFileId ? Boolean(body.enabled ?? true) : false,
        fileId: nextFileId,
        fileName: nextFileId ? sanitizeApkFileName(body.fileName || prev.fileName) : '',
        appName: sanitizeStr(body.appName, 64),
        version: sanitizeStr(body.version, 32),
        releaseNote: sanitizeStr(body.releaseNote, 400),
        sizeBytes: nextFileId ? actualSize : 0,
        downloadCount: fileChanged
          ? 0
          : Math.max(0, Math.round(Number(prev.downloadCount ?? 0) || 0)),
        uploadedAt: fileChanged
          ? now
          : Math.max(0, Math.round(Number(prev.uploadedAt ?? 0) || (nextFileId ? now : 0))),
        updatedAt: now,
      };
      await writeJsonFile(APK_CONFIG_FILE, saved);
      if (prevFileId && prevFileId !== nextFileId) {
        await deleteMediaFiles(prevFileId);
      }
      return saved;
    });

    const available = Boolean(result.enabled && result.fileId);
    res.json({
      available,
      ...result,
      downloadUrl: available ? `/api/apk/download?v=${result.updatedAt || result.uploadedAt || 1}` : '',
    });
  });

  app.delete('/api/admin/apk', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    await withLock('apk_config', async () => {
      const prev = await readJsonFile<Partial<StoredApkConfig>>(
        APK_CONFIG_FILE,
        defaultApkConfig(),
      );
      const prevFileId = sanitizeStr(prev.fileId, 128);
      if (prevFileId) {
        await deleteMediaFiles(prevFileId);
      }
      await writeJsonFile(APK_CONFIG_FILE, {
        ...defaultApkConfig(),
        updatedAt: Date.now(),
      });
    });
    res.json({ok: true});
  });

  app.use('/api', (req, res) => {
    res.status(404).json({error: `API route not found: ${req.path}`});
  });

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: {server: httpServer},
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use('/api/data', (_req, res) => res.status(403).end());
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
  });
}

void startServer();
