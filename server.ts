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
const ADMIN_API_KEYS_FILE = path.join(STORE_DIR, 'admin-api-keys.json');
const ADMIN_CORS_FILE = path.join(STORE_DIR, 'admin-cors.json');
const ADMIN_EVENTS_FILE = path.join(STORE_DIR, 'admin-events.json');
const API_KEY_RATE_LIMIT_FILE = path.join(STORE_DIR, '.api_key_rate_limit.json');
const APK_CONFIG_FILE = path.join(STORE_DIR, 'apk_config.json');
const KEYWORD_REPLIES_FILE = path.join(STORE_DIR, 'keyword_replies.json');
const MEDIA_DIR = path.join(STORE_DIR, 'media');
const CONV_DIR = path.join(STORE_DIR, 'conversations');
const SEQ_DIR = path.join(STORE_DIR, 'sequences');
const DEVICES_DIR = path.join(STORE_DIR, 'devices');
const ADMIN_DEVICES_DIR = path.join(STORE_DIR, 'admin_devices');
const SESSION_DEVICES_DIR = path.join(STORE_DIR, 'session_devices');
const FCM_TOKEN_INDEX_DIR = path.join(STORE_DIR, 'fcm_token_index');
const FCM_SENT_DIR = path.join(STORE_DIR, 'fcm_sent');
const FCM_OAUTH_CACHE_FILE = path.join(STORE_DIR, '.fcm_oauth_cache.json');
const FCM_RATE_LIMIT_FILE = path.join(STORE_DIR, '.fcm_rate_limit.json');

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
    fs.mkdir(DEVICES_DIR, {recursive: true}),
    fs.mkdir(ADMIN_DEVICES_DIR, {recursive: true}),
    fs.mkdir(SESSION_DEVICES_DIR, {recursive: true}),
    fs.mkdir(FCM_TOKEN_INDEX_DIR, {recursive: true}),
    fs.mkdir(FCM_SENT_DIR, {recursive: true}),
  ]);
}

function isValidId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function isValidSessionId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{16,64}$/.test(id);
}

function isValidDeviceId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{16,64}$/.test(id);
}

function isValidFcmToken(token: string): boolean {
  if (token.length < 32 || token.length > 512) return false;
  if (/[\s\x00-\x1f\x7f]/.test(token)) return false;
  return /^[a-zA-Z0-9_.:+\/=-]+$/.test(token);
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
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

interface StoredAdminApiKey {
  id: string;
  label: string;
  keyPrefix: string;
  keyHash: string;
  createdAt: number;
  lastUsedAt?: number;
  createdByEmail: string;
}

interface AdminDeviceRecord {
  deviceId: string;
  fcmToken: string;
  platform: 'android' | 'web';
  deliveryMode: 'hybrid' | 'data_only';
  appVersion: string;
  deviceLabel: string;
  createdAt: number;
  updatedAt: number;
  lastSuccessAt?: number;
  lastError?: string;
  lastErrorAt?: number;
}

interface AdminEventRecord {
  id: string;
  type: 'customer_message' | 'code_submitted' | 'incoming_call';
  sessionId: string;
  customerLabel: string;
  title: string;
  body: string;
  messageId?: string;
  code?: string;
  callType?: 'video' | 'audio';
  createdAt: number;
}

function getClientIpHash(req: Request): string {
  const rawIp =
    (typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0]
      : req.ip) || 'unknown';
  return crypto.createHash('sha256').update(rawIp.trim()).digest('hex');
}

function normalizeOriginValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return '';
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase();
    if (!host) return '';
    if (proto === 'https:') {
      return `https://${host}`;
    }
    if (proto === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return `http://${host}`;
    }
    if ((proto === 'capacitor:' || proto === 'ionic:') && parsed.hostname === 'localhost') {
      return `${proto}//${host}`;
    }
    return '';
  } catch {
    return '';
  }
}

async function getConfiguredCorsOrigins(): Promise<string[]> {
  const saved = await readJsonFile<{allowedOrigins?: unknown[]}>(ADMIN_CORS_FILE, {});
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(saved.allowedOrigins)) {
    for (const item of saved.allowedOrigins) {
      const normalized = normalizeOriginValue(item);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
      if (out.length >= 25) break;
    }
  }
  return out;
}

async function isOriginAllowedForCors(originHeader: string, req: Request): Promise<string> {
  const normalized = normalizeOriginValue(originHeader);
  if (!normalized) return '';

  const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (reqHost && (normalized === `https://${reqHost}` || normalized === `http://${reqHost}`)) {
    return normalized;
  }

  if (
    /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/.test(normalized) ||
    /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.usercontent\.goog$/.test(normalized) ||
    normalized === 'https://aistudio.google.com' ||
    /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:web\.app|firebaseapp\.com)$/.test(normalized) ||
    /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(normalized) ||
    /^(?:capacitor|ionic):\/\/localhost$/.test(normalized) ||
    /^https:\/\/localhost(?::\d{1,5})?$/.test(normalized)
  ) {
    return normalized;
  }

  const configured = await getConfiguredCorsOrigins();
  if (configured.includes(normalized)) {
    return normalized;
  }
  return '';
}

function extractAdminToken(req: Request): string {
  const xApiKey = req.headers['x-admin-api-key'];
  const xToken = req.headers['x-admin-token'];
  const authHeader = req.headers.authorization;
  const candidates = [
    typeof xApiKey === 'string' ? xApiKey : '',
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

async function isApiKeyRateLimited(req: Request): Promise<boolean> {
  const ipHash = getClientIpHash(req);
  const nowSec = Math.floor(Date.now() / 1000);
  const data = await readJsonFile<Record<string, number[]>>(API_KEY_RATE_LIMIT_FILE, {});
  const hits = Array.isArray(data[ipHash])
    ? data[ipHash].filter((ts) => typeof ts === 'number' && nowSec - ts < 60)
    : [];
  return hits.length >= 20;
}

async function recordFailedApiKeyAttempt(req: Request): Promise<void> {
  const ipHash = getClientIpHash(req);
  const nowSec = Math.floor(Date.now() / 1000);
  await withLock('api_key_rate', async () => {
    const all = await readJsonFile<Record<string, number[]>>(API_KEY_RATE_LIMIT_FILE, {});
    const cleaned: Record<string, number[]> = {};
    for (const [k, list] of Object.entries(all)) {
      if (!Array.isArray(list)) continue;
      const recent = list.filter((ts) => typeof ts === 'number' && nowSec - ts < 60);
      if (recent.length > 0) cleaned[k] = recent;
    }
    cleaned[ipHash] = [...(cleaned[ipHash] ?? []), nowSec];
    await writeJsonFile(API_KEY_RATE_LIMIT_FILE, cleaned);
  });
}

async function verifyAdminApiKey(req: Request, rawKey: string): Promise<StoredAdminApiKey | null> {
  if (!/^pza_adm_[a-f0-9]{64}$/.test(rawKey)) {
    await recordFailedApiKeyAttempt(req);
    return null;
  }
  const candidateHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const candidateBuf = Buffer.from(candidateHash, 'utf8');
  const data = await readJsonFile<{keys?: StoredAdminApiKey[]}>(ADMIN_API_KEYS_FILE, {});
  const keys = Array.isArray(data.keys) ? data.keys : [];
  let matched: StoredAdminApiKey | null = null;
  for (const item of keys) {
    if (!item || typeof item.keyHash !== 'string' || item.keyHash.length !== 64) {
      continue;
    }
    const storedBuf = Buffer.from(item.keyHash, 'utf8');
    if (storedBuf.length === candidateBuf.length && crypto.timingSafeEqual(candidateBuf, storedBuf)) {
      matched = item;
    }
  }
  if (!matched) {
    await recordFailedApiKeyAttempt(req);
    return null;
  }

  const now = Date.now();
  if (!matched.lastUsedAt || now - matched.lastUsedAt > 60_000) {
    const matchedId = matched.id;
    void withLock('admin_api_keys', async () => {
      const latest = await readJsonFile<{keys?: StoredAdminApiKey[]}>(ADMIN_API_KEYS_FILE, {});
      const list = Array.isArray(latest.keys) ? latest.keys : [];
      const target = list.find((k) => k.id === matchedId);
      if (target) {
        target.lastUsedAt = now;
        await writeJsonFile(ADMIN_API_KEYS_FILE, {keys: list});
      }
    });
  }

  return matched;
}

async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  const token = extractAdminToken(req);
  if (!token) {
    res.status(401).json({error: 'Missing admin authorization token or API key.'});
    return false;
  }

  if (token.startsWith('pza_adm_')) {
    if (await isApiKeyRateLimited(req)) {
      res.status(429).json({error: 'Too many invalid API key attempts. Please wait a minute.'});
      return false;
    }
    const matchedKey = await verifyAdminApiKey(req, token);
    if (!matchedKey) {
      res.status(401).json({error: 'Invalid or revoked Admin API Key.'});
      return false;
    }
    res.locals.adminEmail = matchedKey.createdByEmail || DEFAULT_ADMIN_EMAIL;
    res.locals.adminAuthMethod = 'api_key';
    res.locals.adminKeyId = matchedKey.id;
    return true;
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
    res.locals.adminAuthMethod = 'google_token';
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
    res.locals.adminAuthMethod = 'google_token';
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
  blocked?: boolean;
  blockedAt?: number;
  activeCallType?: 'video' | 'audio';
  activeCallPhase?: 'ringing' | 'connecting' | 'connected';
  activeCallStartedAt?: number;
  activeCallUpdatedAt?: number;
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
      blocked: false,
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

function clearActiveCallFields(summary: ConversationSummary): void {
  delete summary.activeCallType;
  delete summary.activeCallPhase;
  delete summary.activeCallStartedAt;
  delete summary.activeCallUpdatedAt;
}

function sanitizeSummaryForRead(
  summary: ConversationSummary,
  now: number = Date.now(),
): ConversationSummary {
  const copy: ConversationSummary = {...summary};
  const updatedAt = typeof copy.activeCallUpdatedAt === 'number' ? copy.activeCallUpdatedAt : 0;
  if (copy.blocked || !copy.activeCallType || now - updatedAt > 20_000) {
    clearActiveCallFields(copy);
  }
  return copy;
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

// =========================================================================
// FCM HTTP v1 & Guest Device Registration Helpers
// =========================================================================

interface StoredDeviceRecord {
  deviceId: string;
  fcmToken: string;
  sessionId: string;
  platform: 'android';
  deliveryMode: 'hybrid' | 'data_only';
  appVersion: string;
  createdAt: number;
  updatedAt: number;
  lastSuccessAt?: number;
  lastError?: string;
  lastErrorAt?: number;
}

interface ParsedServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

function deviceFilePath(deviceId: string): string {
  return path.join(DEVICES_DIR, `${deviceId}.json`);
}

function sessionDevicesFilePath(sessionId: string): string {
  return path.join(SESSION_DEVICES_DIR, `${sessionId}.json`);
}

function fcmTokenIndexPath(fcmToken: string): string {
  const hash = crypto.createHash('sha256').update(fcmToken).digest('hex');
  return path.join(FCM_TOKEN_INDEX_DIR, `${hash}.json`);
}

function fcmSentFilePath(sessionId: string): string {
  return path.join(FCM_SENT_DIR, `${sessionId}.json`);
}

async function isPathInsideForbiddenWebDirs(candidatePath: string): Promise<boolean> {
  try {
    const resolved = await fs.realpath(candidatePath);
    const forbiddenDirs = [
      path.join(__dirname, 'public'),
      path.join(__dirname, 'dist'),
      path.join(__dirname, 'src'),
    ];
    for (const dir of forbiddenDirs) {
      const realDir = await fs.realpath(dir).catch(() => null);
      if (!realDir) continue;
      if (resolved === realDir || resolved.startsWith(realDir + path.sep)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function parseValidatedServiceAccountJson(
  rawJson: string,
  fallbackProjectId: string,
): ParsedServiceAccount | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (parsed.type !== 'service_account') return null;
    const clientEmail = sanitizeStr(parsed.client_email, 256);
    const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';
    const projectId = sanitizeStr(parsed.project_id, 128) || fallbackProjectId;
    const tokenUri =
      sanitizeStr(parsed.token_uri, 256) || 'https://oauth2.googleapis.com/token';
    if (!clientEmail || !privateKey.includes('PRIVATE KEY')) {
      return null;
    }
    return {projectId, clientEmail, privateKey, tokenUri};
  } catch {
    return null;
  }
}

async function loadFirebaseServiceAccount(): Promise<{
  credentials: ParsedServiceAccount | null;
  source: 'env_json' | 'env_path' | 'private_dir' | 'missing';
}> {
  const fallbackProjectId = await getAppletProjectId();
  const envJson = (process.env.FCM_SERVICE_ACCOUNT_JSON ?? '').trim();
  if (envJson) {
    const parsed = parseValidatedServiceAccountJson(envJson, fallbackProjectId);
    if (parsed) return {credentials: parsed, source: 'env_json'};
  }

  const candidates: Array<{filePath: string; source: 'env_path' | 'private_dir'}> = [];
  const envPath = (process.env.FCM_SERVICE_ACCOUNT_PATH ?? '').trim();
  if (envPath) {
    candidates.push({filePath: envPath, source: 'env_path'});
  }
  const parentAboveRoot = path.resolve(__dirname, '..');
  candidates.push({
    filePath: path.join(parentAboveRoot, 'pingza-private', 'firebase-service-account.json'),
    source: 'private_dir',
  });
  candidates.push({
    filePath: path.join(parentAboveRoot, 'private', 'firebase-service-account.json'),
    source: 'private_dir',
  });

  for (const item of candidates) {
    const stat = await fs.stat(item.filePath).catch(() => null);
    if (!stat?.isFile()) continue;
    if (await isPathInsideForbiddenWebDirs(item.filePath)) continue;
    const raw = await fs.readFile(item.filePath, 'utf-8').catch(() => '');
    if (!raw) continue;
    const parsed = parseValidatedServiceAccountJson(raw, fallbackProjectId);
    if (parsed) return {credentials: parsed, source: item.source};
  }

  return {credentials: null, source: 'missing'};
}

async function getFcmAccessToken(
  sa: ParsedServiceAccount,
  forceRefresh = false,
): Promise<string | null> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!forceRefresh) {
    const cached = await readJsonFile<{
      clientEmail?: string;
      accessToken?: string;
      expiresAt?: number;
    }>(FCM_OAUTH_CACHE_FILE, {});
    if (
      cached.accessToken &&
      cached.clientEmail === sa.clientEmail &&
      Number(cached.expiresAt || 0) > nowSec + 60
    ) {
      return cached.accessToken;
    }
  }

  return withLock('fcm_oauth', async () => {
    const nowInner = Math.floor(Date.now() / 1000);
    if (!forceRefresh) {
      const cached = await readJsonFile<{
        clientEmail?: string;
        accessToken?: string;
        expiresAt?: number;
      }>(FCM_OAUTH_CACHE_FILE, {});
      if (
        cached.accessToken &&
        cached.clientEmail === sa.clientEmail &&
        Number(cached.expiresAt || 0) > nowInner + 60
      ) {
        return cached.accessToken;
      }
    }

    try {
      const header = base64UrlEncode(JSON.stringify({alg: 'RS256', typ: 'JWT'}));
      const claims = base64UrlEncode(
        JSON.stringify({
          iss: sa.clientEmail,
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: sa.tokenUri,
          iat: nowInner,
          exp: nowInner + 3600,
        }),
      );
      const signingInput = `${header}.${claims}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(signingInput);
      signer.end();
      const signature = signer.sign(sa.privateKey);
      const jwt = `${signingInput}.${base64UrlEncode(signature)}`;

      const form = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      });

      const res = await fetch(sa.tokenUri, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: form.toString(),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const decoded = (await res.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (!decoded.access_token) return null;
      const expiresIn = Math.max(120, Number(decoded.expires_in || 3600));
      await writeJsonFile(FCM_OAUTH_CACHE_FILE, {
        clientEmail: sa.clientEmail,
        accessToken: decoded.access_token,
        expiresAt: nowInner + expiresIn,
      });
      return decoded.access_token;
    } catch {
      return null;
    }
  });
}

async function attachDeviceToSession(
  sessionId: string,
  deviceId: string,
): Promise<void> {
  if (!isValidSessionId(sessionId) || !isValidDeviceId(deviceId)) return;
  await withLock(`sdev_${sessionId}`, async () => {
    const filePath = sessionDevicesFilePath(sessionId);
    const data = await readJsonFile<{deviceIds?: unknown[]}>(filePath, {});
    const ids = Array.isArray(data.deviceIds) ? data.deviceIds : [];
    const cleaned = ids.filter(
      (id): id is string =>
        typeof id === 'string' && isValidDeviceId(id) && id !== deviceId,
    );
    cleaned.push(deviceId);
    await writeJsonFile(filePath, {
      sessionId,
      deviceIds: cleaned.slice(-20),
      updatedAt: Date.now(),
    });
  });
}

async function detachDeviceFromSession(
  sessionId: string,
  deviceId: string,
): Promise<void> {
  if (!isValidSessionId(sessionId) || !isValidDeviceId(deviceId)) return;
  await withLock(`sdev_${sessionId}`, async () => {
    const filePath = sessionDevicesFilePath(sessionId);
    const data = await readJsonFile<{deviceIds?: unknown[]} | null>(filePath, null);
    if (!data) return;
    const ids = Array.isArray(data.deviceIds) ? data.deviceIds : [];
    const next = ids.filter(
      (id): id is string => typeof id === 'string' && id !== deviceId,
    );
    if (next.length === 0) {
      await fs.unlink(filePath).catch(() => {});
    } else {
      await writeJsonFile(filePath, {
        sessionId,
        deviceIds: next,
        updatedAt: Date.now(),
      });
    }
  });
}

async function removeStaleDeviceToken(
  deviceId: string,
  expectedToken = '',
): Promise<void> {
  if (!isValidDeviceId(deviceId)) return;
  await withLock(`dev_${deviceId}`, async () => {
    const filePath = deviceFilePath(deviceId);
    const rec = await readJsonFile<StoredDeviceRecord | null>(filePath, null);
    if (!rec) return;
    const currentToken = rec.fcmToken || '';
    if (expectedToken && currentToken && currentToken !== expectedToken) {
      return;
    }
    const linkedSession = rec.sessionId || '';
    if (currentToken) {
      const idxPath = fcmTokenIndexPath(currentToken);
      const idx = await readJsonFile<{deviceId?: string} | null>(idxPath, null);
      if (idx?.deviceId === deviceId) {
        await fs.unlink(idxPath).catch(() => {});
      }
    }
    await fs.unlink(filePath).catch(() => {});
    if (linkedSession) {
      await detachDeviceFromSession(linkedSession, deviceId);
    }
  });
}

async function checkDeviceRegisterRateLimit(
  req: Request,
  deviceId: string,
): Promise<boolean> {
  const rawIp =
    (typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0]
      : req.ip) || 'unknown';
  const ipKey = `ip_${crypto.createHash('sha256').update(rawIp.trim()).digest('hex')}`;
  const devKey = `dev_${deviceId}`;
  const nowSec = Math.floor(Date.now() / 1000);

  return withLock('fcm_rate', async () => {
    const all = await readJsonFile<Record<string, number[]>>(FCM_RATE_LIMIT_FILE, {});
    const cleaned: Record<string, number[]> = {};
    for (const [k, list] of Object.entries(all)) {
      if (!Array.isArray(list)) continue;
      const recent = list.filter((ts) => typeof ts === 'number' && nowSec - ts < 60);
      if (recent.length > 0) cleaned[k] = recent;
    }
    const ipHits = cleaned[ipKey] ?? [];
    const devHits = cleaned[devKey] ?? [];
    if (ipHits.length >= 30 || devHits.length >= 15) {
      await writeJsonFile(FCM_RATE_LIMIT_FILE, cleaned);
      return false;
    }
    cleaned[ipKey] = [...ipHits, nowSec];
    cleaned[devKey] = [...devHits, nowSec];
    await writeJsonFile(FCM_RATE_LIMIT_FILE, cleaned);
    return true;
  });
}

async function collectActiveDevicesForSession(
  sessionId: string,
): Promise<Array<{deviceId: string; fcmToken: string; deliveryMode: 'hybrid' | 'data_only'; updatedAt: number}>> {
  const sdev = await readJsonFile<{deviceIds?: unknown[]} | null>(
    sessionDevicesFilePath(sessionId),
    null,
  );
  if (!sdev || !Array.isArray(sdev.deviceIds) || sdev.deviceIds.length === 0) {
    return [];
  }

  const byToken = new Map<
    string,
    {deviceId: string; fcmToken: string; deliveryMode: 'hybrid' | 'data_only'; updatedAt: number}
  >();

  for (const rawId of sdev.deviceIds) {
    if (typeof rawId !== 'string' || !isValidDeviceId(rawId)) continue;
    const rec = await readJsonFile<StoredDeviceRecord | null>(
      deviceFilePath(rawId),
      null,
    );
    if (!rec || rec.sessionId !== sessionId) {
      await detachDeviceFromSession(sessionId, rawId);
      continue;
    }
    if (!isValidFcmToken(rec.fcmToken || '')) continue;
    const prev = byToken.get(rec.fcmToken);
    if (!prev || rec.updatedAt >= prev.updatedAt) {
      byToken.set(rec.fcmToken, {
        deviceId: rawId,
        fcmToken: rec.fcmToken,
        deliveryMode: rec.deliveryMode === 'data_only' ? 'data_only' : 'hybrid',
        updatedAt: rec.updatedAt || 0,
      });
    }
  }
  return Array.from(byToken.values());
}

function isFcmPermanentTokenError(
  httpCode: number,
  errorPayload: Record<string, unknown>,
): boolean {
  const err = (errorPayload.error ?? {}) as Record<string, unknown>;
  const status = String(err.status ?? '').toUpperCase();
  const message = String(err.message ?? '').toLowerCase();
  const details = Array.isArray(err.details) ? err.details : [];
  const codes = details
    .map((d) =>
      d && typeof d === 'object'
        ? String((d as Record<string, unknown>).errorCode ?? '').toUpperCase()
        : '',
    )
    .filter(Boolean);

  if (codes.includes('UNREGISTERED') || status === 'NOT_FOUND' || httpCode === 404) {
    return true;
  }
  if (codes.includes('SENDER_ID_MISMATCH')) {
    return true;
  }
  if (
    (codes.includes('INVALID_ARGUMENT') || status === 'INVALID_ARGUMENT') &&
    (message.includes('registration token') || message.includes('not a valid fcm'))
  ) {
    return true;
  }
  return false;
}

async function sendSingleFcmV1Message(
  projectId: string,
  accessToken: string,
  payload: Record<string, unknown>,
): Promise<{ok: boolean; httpCode: number; body: Record<string, unknown>}> {
  try {
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      },
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {ok: res.ok, httpCode: res.status, body};
  } catch {
    return {ok: false, httpCode: 0, body: {}};
  }
}

async function dispatchAdminReplyPushNotifications(
  sessionId: string,
  convSummary: ConversationSummary,
  msg: StoredMessage,
  previewText: string,
): Promise<void> {
  try {
    const targets = await collectActiveDevicesForSession(sessionId);
    if (targets.length === 0) return;

    const {credentials: sa} = await loadFirebaseServiceAccount();
    if (!sa) return;

    const targetsToSend = await withLock(`fcmsent_${sessionId}`, async () => {
      const sentPath = fcmSentFilePath(sessionId);
      const log = await readJsonFile<
        Record<string, {deviceIds?: string[]; sentAt?: number}>
      >(sentPath, {});
      const existing = log[msg.id] ?? {deviceIds: [], sentAt: Date.now()};
      const alreadySent = Array.isArray(existing.deviceIds) ? existing.deviceIds : [];

      const pending: typeof targets = [];
      const nextIds = [...alreadySent];
      for (const t of targets) {
        if (alreadySent.includes(t.deviceId)) continue;
        pending.push(t);
        nextIds.push(t.deviceId);
      }

      if (pending.length > 0) {
        log[msg.id] = {
          deviceIds: Array.from(new Set(nextIds)),
          sentAt: Date.now(),
        };
        const keys = Object.keys(log);
        if (keys.length > 200) {
          for (const k of keys.slice(0, keys.length - 200)) {
            delete log[k];
          }
        }
        await writeJsonFile(sentPath, log);
      }
      return pending;
    });

    if (targetsToSend.length === 0) return;

    let accessToken = await getFcmAccessToken(sa, false);
    if (!accessToken) return;

    const branding = await readJsonFile<{displayName?: string; appName?: string}>(
      path.join(STORE_DIR, 'branding.json'),
      {},
    );
    const senderName =
      (branding.displayName || '').trim() ||
      (branding.appName || '').trim() ||
      'Pingza';
    const bodyPreview = previewText.trim()
      ? previewText.trim().slice(0, 240)
      : 'New message received';

    const dataMap: Record<string, string> = {
      type: 'admin_reply',
      messageId: msg.id,
      sessionId,
      customerLabel:
        convSummary.customerLabel || `Customer ${sessionId.slice(-4).toUpperCase()}`,
      sender: 'remote',
      senderName: senderName.slice(0, 64),
      messageKind: msg.audio ? 'audio' : 'text',
      preview: bodyPreview,
      audioUrl: msg.audio?.url || '',
      timestamp: String(msg.timestamp || Date.now()),
      clickAction: 'OPEN_CHAT',
    };

    let retriedOauth = false;
    for (const target of targetsToSend) {
      const messagePayload: Record<string, unknown> = {
        token: target.fcmToken,
        data: dataMap,
        android: {
          priority: 'HIGH',
          ttl: '2419200s',
          ...(target.deliveryMode !== 'data_only'
            ? {
                notification: {
                  channel_id: 'pingza_messages',
                  tag: `reply_${msg.id}`,
                  sound: 'default',
                  default_vibrate_timings: true,
                  notification_priority: 'PRIORITY_HIGH',
                  click_action: 'OPEN_CHAT',
                },
              }
            : {}),
        },
        ...(target.deliveryMode !== 'data_only'
          ? {
              notification: {
                title: senderName.slice(0, 64),
                body: bodyPreview,
              },
            }
          : {}),
      };

      let res = await sendSingleFcmV1Message(sa.projectId, accessToken, {
        message: messagePayload,
      });

      if (!res.ok && res.httpCode === 401 && !retriedOauth) {
        retriedOauth = true;
        const refreshed = await getFcmAccessToken(sa, true);
        if (refreshed) {
          accessToken = refreshed;
          res = await sendSingleFcmV1Message(sa.projectId, accessToken, {
            message: messagePayload,
          });
        }
      }

      if (res.ok) {
        await withLock(`dev_${target.deviceId}`, async () => {
          const rec = await readJsonFile<StoredDeviceRecord | null>(
            deviceFilePath(target.deviceId),
            null,
          );
          if (rec && rec.fcmToken === target.fcmToken) {
            rec.lastSuccessAt = Date.now();
            delete rec.lastError;
            delete rec.lastErrorAt;
            await writeJsonFile(deviceFilePath(target.deviceId), rec);
          }
        });
      } else if (isFcmPermanentTokenError(res.httpCode, res.body)) {
        await removeStaleDeviceToken(target.deviceId, target.fcmToken);
      } else {
        const errObj = (res.body.error ?? {}) as {message?: string};
        const errMsg = String(errObj.message || `HTTP ${res.httpCode}`).slice(0, 200);
        await withLock(`dev_${target.deviceId}`, async () => {
          const rec = await readJsonFile<StoredDeviceRecord | null>(
            deviceFilePath(target.deviceId),
            null,
          );
          if (rec && rec.fcmToken === target.fcmToken) {
            rec.lastError = errMsg;
            rec.lastErrorAt = Date.now();
            await writeJsonFile(deviceFilePath(target.deviceId), rec);
          }
        });
      }
    }
  } catch {
    // Notification errors must never interrupt Admin reply flow
  }
}

function adminDeviceFilePath(deviceId: string): string {
  return path.join(ADMIN_DEVICES_DIR, `${deviceId}.json`);
}

async function removeStaleAdminDevice(
  deviceId: string,
  expectedToken = '',
): Promise<void> {
  if (!isValidDeviceId(deviceId)) return;
  await withLock(`adm_dev_${deviceId}`, async () => {
    const fp = adminDeviceFilePath(deviceId);
    const rec = await readJsonFile<AdminDeviceRecord | null>(fp, null);
    if (!rec) return;
    if (expectedToken && rec.fcmToken && rec.fcmToken !== expectedToken) return;
    await fs.unlink(fp).catch(() => {});
  });
}

async function recordAndNotifyCustomerEvent(
  eventInput: Omit<AdminEventRecord, 'id' | 'createdAt'>,
): Promise<void> {
  try {
    const event: AdminEventRecord = {
      ...eventInput,
      id: `evt_${crypto.randomBytes(8).toString('hex')}`,
      createdAt: Date.now(),
    };

    await withLock('admin_events', async () => {
      const store = await readJsonFile<{events?: AdminEventRecord[]}>(
        ADMIN_EVENTS_FILE,
        {},
      );
      const list = Array.isArray(store.events) ? store.events : [];
      list.push(event);
      await writeJsonFile(ADMIN_EVENTS_FILE, {
        events: list.slice(-100),
      });
    });

    const entries = await fs.readdir(ADMIN_DEVICES_DIR).catch(() => []);
    const targets: AdminDeviceRecord[] = [];
    const seenTokens = new Set<string>();
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const rec = await readJsonFile<AdminDeviceRecord | null>(
        path.join(ADMIN_DEVICES_DIR, file),
        null,
      );
      if (!rec || !isValidFcmToken(rec.fcmToken || '')) continue;
      if (seenTokens.has(rec.fcmToken)) continue;
      seenTokens.add(rec.fcmToken);
      targets.push(rec);
    }

    if (targets.length === 0) return;
    const {credentials: sa} = await loadFirebaseServiceAccount();
    if (!sa) return;

    let accessToken = await getFcmAccessToken(sa, false);
    if (!accessToken) return;

    const dataMap: Record<string, string> = {
      type: event.type,
      eventId: event.id,
      sessionId: event.sessionId,
      customerLabel: event.customerLabel.slice(0, 64),
      title: event.title.slice(0, 80),
      body: event.body.slice(0, 240),
      messageId: event.messageId || '',
      code: event.code || '',
      callType: event.callType || '',
      timestamp: String(event.createdAt),
      clickAction: 'OPEN_ADMIN_CHAT',
    };

    let retriedOauth = false;
    for (const target of targets) {
      const messagePayload: Record<string, unknown> = {
        token: target.fcmToken,
        data: dataMap,
      };

      if (target.platform === 'web') {
        messagePayload.notification = {
          title: event.title.slice(0, 80),
          body: event.body.slice(0, 240),
        };
        messagePayload.webpush = {
          headers: {Urgency: 'high'},
          notification: {
            title: event.title.slice(0, 80),
            body: event.body.slice(0, 240),
            icon: '/api/branding/icon.png',
            badge: '/api/branding/icon.png',
            tag: `adm_${event.sessionId}`,
            renotify: true,
          },
          fcm_options: {link: '/'},
        };
      } else {
        messagePayload.android = {
          priority: 'HIGH',
          ttl: '2419200s',
          ...(target.deliveryMode !== 'data_only'
            ? {
                notification: {
                  channel_id: 'pingza_admin_alerts',
                  tag: `adm_${event.sessionId}`,
                  sound: 'default',
                  default_vibrate_timings: true,
                  notification_priority: 'PRIORITY_HIGH',
                  click_action: 'OPEN_ADMIN_CHAT',
                },
              }
            : {}),
        };
        if (target.deliveryMode !== 'data_only') {
          messagePayload.notification = {
            title: event.title.slice(0, 80),
            body: event.body.slice(0, 240),
          };
        }
      }

      let res = await sendSingleFcmV1Message(sa.projectId, accessToken, {
        message: messagePayload,
      });
      if (!res.ok && res.httpCode === 401 && !retriedOauth) {
        retriedOauth = true;
        const refreshed = await getFcmAccessToken(sa, true);
        if (refreshed) {
          accessToken = refreshed;
          res = await sendSingleFcmV1Message(sa.projectId, accessToken, {
            message: messagePayload,
          });
        }
      }

      if (res.ok) {
        await withLock(`adm_dev_${target.deviceId}`, async () => {
          const rec = await readJsonFile<AdminDeviceRecord | null>(
            adminDeviceFilePath(target.deviceId),
            null,
          );
          if (rec && rec.fcmToken === target.fcmToken) {
            rec.lastSuccessAt = Date.now();
            delete rec.lastError;
            delete rec.lastErrorAt;
            await writeJsonFile(adminDeviceFilePath(target.deviceId), rec);
          }
        });
      } else if (isFcmPermanentTokenError(res.httpCode, res.body)) {
        await removeStaleAdminDevice(target.deviceId, target.fcmToken);
      } else {
        const errObj = (res.body.error ?? {}) as {message?: string};
        const errMsg = String(errObj.message || `HTTP ${res.httpCode}`).slice(0, 200);
        await withLock(`adm_dev_${target.deviceId}`, async () => {
          const rec = await readJsonFile<AdminDeviceRecord | null>(
            adminDeviceFilePath(target.deviceId),
            null,
          );
          if (rec && rec.fcmToken === target.fcmToken) {
            rec.lastError = errMsg;
            rec.lastErrorAt = Date.now();
            await writeJsonFile(adminDeviceFilePath(target.deviceId), rec);
          }
        });
      }
    }
  } catch {
    // Admin alert failures must never block customer endpoints
  }
}

async function startServer(): Promise<void> {
  await ensureStorageDirs();

  const app = express();

  app.use('/api', async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (originHeader) {
      const allowedOrigin = await isOriginAllowedForCors(originHeader, req);
      if (allowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
        res.setHeader('Vary', 'Origin');
        res.setHeader(
          'Access-Control-Allow-Methods',
          'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        );
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Admin-Token, X-Admin-Api-Key, X-Media-Id, X-Chunk-Index, X-Total-Chunks, X-Mime-Type, X-File-Name',
        );
        res.setHeader('Access-Control-Max-Age', '86400');
      }
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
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
    res.setHeader('X-Accel-Buffering', 'no');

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
    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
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

  // 2. Branding & Dynamic PWA Manifest / App Icon
  app.get(
    ['/manifest.webmanifest', '/api/branding/manifest.webmanifest'],
    async (_req, res) => {
      const branding = await readJsonFile<{
        displayName?: string;
        appName?: string;
        appIconDataUrl?: string;
        updatedAt?: number;
      }>(path.join(STORE_DIR, 'branding.json'), {});
      const appName = sanitizeStr(branding.appName, 64);
      const displayName = sanitizeStr(branding.displayName, 64);
      const effectiveName = appName || displayName || 'Messages';
      const shortName = effectiveName.slice(0, 12);
      const appIconDataUrl =
        typeof branding.appIconDataUrl === 'string'
          ? branding.appIconDataUrl.trim()
          : '';
      const updatedAt =
        typeof branding.updatedAt === 'number' ? branding.updatedAt : 1;
      const hasCustomPng = appIconDataUrl.startsWith('data:image/png;base64,');

      const icons = hasCustomPng
        ? [
            {
              src: `/api/branding/icon.png?s=192&v=${updatedAt}`,
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: `/api/branding/icon.png?s=512&v=${updatedAt}`,
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: `/api/branding/icon.png?s=maskable&v=${updatedAt}`,
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ]
        : [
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
          ];

      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.json({
        id: '/',
        name: effectiveName,
        short_name: shortName,
        description: 'A modern, mobile-first single-page messaging interface.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['standalone', 'minimal-ui'],
        orientation: 'portrait-primary',
        background_color: '#0B0D11',
        theme_color: '#0B0D11',
        prefer_related_applications: false,
        icons,
      });
    },
  );

  app.get('/api/branding/icon.png', async (_req, res) => {
    const branding = await readJsonFile<{appIconDataUrl?: string}>(
      path.join(STORE_DIR, 'branding.json'),
      {},
    );
    const appIconDataUrl =
      typeof branding.appIconDataUrl === 'string'
        ? branding.appIconDataUrl.trim()
        : '';
    const prefix = 'data:image/png;base64,';
    if (appIconDataUrl.startsWith(prefix)) {
      const buf = Buffer.from(appIconDataUrl.slice(prefix.length), 'base64');
      if (buf.length > 8) {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.send(buf);
        return;
      }
    }
    const fallback = path.join(__dirname, 'public', 'pwa-512x512.png');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(fallback);
  });

  app.get(['/api/settings/branding', '/api/admin/settings/branding'], async (req, res) => {
    if (req.path.startsWith('/api/admin/') && !(await requireAdmin(req, res))) {
      return;
    }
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
  app.get(
    ['/api/settings/welcome-call', '/api/admin/settings/welcome-call'],
    async (req, res) => {
      if (req.path.startsWith('/api/admin/') && !(await requireAdmin(req, res))) {
        return;
      }
      const cfg = await readJsonFile<{videoId?: string; [k: string]: unknown}>(
        path.join(STORE_DIR, 'welcome_call.json'),
        {
          enabled: true,
          videoId: '',
          videoFileName: '',
          videoMimeType: 'video/mp4',
          videoDurationSec: 0,
          callDurationSec: 30,
          ringDurationSec: 5,
          updatedAt: Date.now(),
        },
      );
      const vid = sanitizeStr(cfg.videoId, 128);
      res.json({
        ...cfg,
        ...(vid ? {videoUrl: `/api/media/${vid}`} : {}),
      });
    },
  );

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
  const hydrateAudioItems = (rawMessages: unknown[]): unknown[] =>
    rawMessages.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'audio' && obj.audio && typeof obj.audio === 'object') {
        const a = obj.audio as Record<string, unknown>;
        const sid = sanitizeStr(a.storageId, 128);
        if (sid && isValidId(sid)) {
          return {
            ...obj,
            audio: {
              ...a,
              url: `/api/media/${sid}`,
            },
          };
        }
      }
      return item;
    });

  app.get(
    ['/api/settings/sequences/:key', '/api/admin/settings/sequences/:key'],
    async (req, res) => {
      if (req.path.startsWith('/api/admin/') && !(await requireAdmin(req, res))) {
        return;
      }
      const key = sanitizeStr(req.params.key, 64);
      if (!VALID_SEQUENCES.has(key)) {
        res.status(404).json({error: 'Invalid sequence key.'});
        return;
      }
      const seq = await readJsonFile<{
        enabled?: boolean;
        messages?: unknown[];
        updatedAt?: number;
      }>(path.join(SEQ_DIR, `${key}.json`), {
        enabled: true,
        messages: [],
        updatedAt: Date.now(),
      });
      res.json({
        enabled: seq.enabled !== undefined ? Boolean(seq.enabled) : true,
        messages: hydrateAudioItems(
          Array.isArray(seq.messages) ? seq.messages : [],
        ),
        updatedAt: Number(seq.updatedAt ?? Date.now()),
      });
    },
  );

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

  // 4b. Keyword-based auto-replies (triggered after built-in stages finish)
  app.get(
    ['/api/settings/keyword-replies', '/api/admin/settings/keyword-replies'],
    async (req, res) => {
      if (req.path.startsWith('/api/admin/') && !(await requireAdmin(req, res))) {
        return;
      }
      const cfg = await readJsonFile<{
        enabled?: boolean;
        rules?: Array<Record<string, unknown>>;
        updatedAt?: number;
      }>(KEYWORD_REPLIES_FILE, {
        enabled: true,
        rules: [],
        updatedAt: Date.now(),
      });
      const rules = (Array.isArray(cfg.rules) ? cfg.rules : []).map((rule) => {
        if (!rule || typeof rule !== 'object') return rule;
        return {
          ...rule,
          messages: hydrateAudioItems(
            Array.isArray(rule.messages) ? rule.messages : [],
          ),
        };
      });
      res.json({
        enabled: cfg.enabled !== undefined ? Boolean(cfg.enabled) : true,
        rules,
        updatedAt: Number(cfg.updatedAt ?? Date.now()),
      });
    },
  );

  app.put('/api/admin/settings/keyword-replies', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawRules = Array.isArray(body.rules) ? body.rules : [];
    const cleanRules: Array<Record<string, unknown>> = [];

    for (const rawRuleObj of rawRules) {
      if (!rawRuleObj || typeof rawRuleObj !== 'object' || cleanRules.length >= 100) {
        continue;
      }
      const rawRule = rawRuleObj as Record<string, unknown>;
      const rawId = typeof rawRule.id === 'string' ? rawRule.id.trim() : '';
      const ruleId = isValidId(rawId)
        ? rawId
        : `kwrule_${crypto.randomBytes(6).toString('hex')}`;
      const ruleTitle = sanitizeStr(rawRule.title, 80);
      const ruleEnabled =
        rawRule.enabled !== undefined ? Boolean(rawRule.enabled) : true;

      const rawKeywords = Array.isArray(rawRule.keywords) ? rawRule.keywords : [];
      const cleanKeywords: string[] = [];
      const seenKw = new Set<string>();
      for (const rawKw of rawKeywords) {
        if (typeof rawKw !== 'string' && typeof rawKw !== 'number') continue;
        const kw = sanitizeStr(String(rawKw), 120);
        if (!kw) continue;
        const kwKey = kw.toLowerCase();
        if (seenKw.has(kwKey)) continue;
        seenKw.add(kwKey);
        cleanKeywords.push(kw);
        if (cleanKeywords.length >= 50) break;
      }

      const rawMsgs = Array.isArray(rawRule.messages) ? rawRule.messages : [];
      const cleanMsgs: unknown[] = [];
      for (const rawItem of rawMsgs) {
        if (!rawItem || typeof rawItem !== 'object' || cleanMsgs.length >= 20) {
          continue;
        }
        const item = rawItem as Record<string, unknown>;
        const rawItemId = typeof item.id === 'string' ? item.id.trim() : '';
        const itemId = isValidId(rawItemId)
          ? rawItemId
          : `kwm_${crypto.randomBytes(6).toString('hex')}`;
        const type = item.type === 'audio' ? 'audio' : 'text';
        const entry: Record<string, unknown> = {
          id: itemId,
          type,
          text: typeof item.text === 'string' ? item.text.slice(0, 4000) : '',
        };
        if (type === 'audio' && item.audio && typeof item.audio === 'object') {
          const a = item.audio as Record<string, unknown>;
          const storageId = sanitizeStr(a.storageId, 128);
          if (storageId && isValidId(storageId)) {
            entry.audio = {
              storageId,
              fileName: sanitizeStr(a.fileName, 200) || 'audio.mp3',
              mimeType: sanitizeStr(a.mimeType, 100) || 'audio/mpeg',
              durationSec: Math.max(
                0,
                Math.min(3600, Math.round(Number(a.durationSec ?? 0) || 0)),
              ),
            };
          }
        }
        cleanMsgs.push(entry);
      }

      cleanRules.push({
        id: ruleId,
        enabled: ruleEnabled,
        title: ruleTitle,
        keywords: cleanKeywords,
        messages: cleanMsgs,
        updatedAt: Date.now(),
      });
    }

    const saved = {
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      rules: cleanRules,
      updatedAt: Date.now(),
    };
    await withLock('keyword_replies', async () => {
      await writeJsonFile(KEYWORD_REPLIES_FILE, saved);
    });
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
    const all = await readJsonFile<
      Record<string, {videoId?: string; updatedAt?: number; [k: string]: unknown}>
    >(path.join(STORE_DIR, 'video_gallery.json'), {});
    const items = Object.values(all)
      .filter((x) => x && typeof x === 'object')
      .map((x) => {
        const vid = sanitizeStr(x.videoId, 128);
        return {
          ...x,
          ...(vid ? {videoUrl: `/api/media/${vid}`} : {}),
        };
      })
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

      if (conv.summary.blocked) {
        return {
          errorStatus: 403,
          error: 'You have been blocked from sending messages.',
          blocked: true,
        };
      }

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
      return {conversation: conv.summary, message: msg, isNew: true};
    });

    if ('errorStatus' in result && result.errorStatus) {
      res.status(result.errorStatus).json({
        error: result.error,
        blocked: Boolean(result.blocked),
      });
      return;
    }

    if (
      sender === 'customer' &&
      'isNew' in result &&
      result.isNew &&
      result.conversation
    ) {
      const label =
        result.conversation.customerLabel ||
        `Customer ${sessionId.slice(-4).toUpperCase()}`;
      void recordAndNotifyCustomerEvent({
        type: 'customer_message',
        sessionId,
        customerLabel: label,
        title: `New message from ${label}`,
        body: previewText || 'New message received',
        messageId: msg.id,
      });
    }

    res.json({ok: true, conversation: result.conversation, message: result.message});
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

    const result = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      if (conv.summary.blocked) {
        clearActiveCallFields(conv.summary);
        await writeJsonFile(convPath(sessionId), conv);
        return {
          errorStatus: 403,
          error: 'You have been blocked from making calls.',
          blocked: true,
        };
      }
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
      clearActiveCallFields(conv.summary);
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
      return {conversation: conv.summary};
    });

    if ('errorStatus' in result && result.errorStatus) {
      res.status(result.errorStatus).json({
        error: result.error,
        blocked: Boolean(result.blocked),
      });
      return;
    }

    res.json({ok: true, conversation: result.conversation});
  });

  app.post('/api/conversations/:sessionId/call-status', async (req, res) => {
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const active = Boolean(body.active);
    const callType = body.callType === 'audio' ? 'audio' : 'video';
    const phase =
      body.phase === 'connecting' || body.phase === 'connected'
        ? body.phase
        : 'ringing';

    const result = await withLock(`conv_${sessionId}`, async () => {
      const existing = await readJsonFile<StoredConversation | null>(
        convPath(sessionId),
        null,
      );
      if (!active && !existing) {
        return {conversation: null};
      }
      const conv = existing ?? createInitialConversation(sessionId);
      const now = Date.now();
      let newlyStartedCall = false;

      if (active) {
        if (conv.summary.blocked) {
          clearActiveCallFields(conv.summary);
          await writeJsonFile(convPath(sessionId), conv);
          return {
            errorStatus: 403,
            error: 'You have been blocked from making calls.',
            blocked: true,
          };
        }

        const wasAlreadyActive = Boolean(conv.summary.activeCallType);
        newlyStartedCall = !wasAlreadyActive;
        const transitionedToConnected =
          phase === 'connected' && conv.summary.activeCallPhase !== 'connected';
        const callTypeChanged =
          wasAlreadyActive && conv.summary.activeCallType !== callType;

        if (
          !wasAlreadyActive ||
          callTypeChanged ||
          transitionedToConnected ||
          typeof conv.summary.activeCallStartedAt !== 'number'
        ) {
          conv.summary.activeCallStartedAt = now;
        }

        conv.summary.activeCallType = callType;
        conv.summary.activeCallPhase = phase;
        conv.summary.activeCallUpdatedAt = now;
        if (!wasAlreadyActive) {
          conv.summary.updatedAt = now;
        }
        await writeJsonFile(convPath(sessionId), conv);
      } else {
        const hadActive = Boolean(conv.summary.activeCallType);
        clearActiveCallFields(conv.summary);
        if (hadActive) {
          await writeJsonFile(convPath(sessionId), conv);
        }
      }

      return {conversation: conv.summary, newlyStartedCall};
    });

    if ('errorStatus' in result && result.errorStatus) {
      res.status(result.errorStatus).json({
        error: result.error,
        blocked: Boolean(result.blocked),
      });
      return;
    }

    if (
      active &&
      'newlyStartedCall' in result &&
      result.newlyStartedCall &&
      result.conversation
    ) {
      const label =
        result.conversation.customerLabel ||
        `Customer ${sessionId.slice(-4).toUpperCase()}`;
      void recordAndNotifyCustomerEvent({
        type: 'incoming_call',
        sessionId,
        customerLabel: label,
        title: `${callType === 'video' ? 'Incoming video call' : 'Incoming audio call'}`,
        body: `${label} is calling you now`,
        callType,
      });
    }

    res.json({ok: true, conversation: result.conversation});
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

    const result = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      if (conv.summary.blocked) {
        return {
          errorStatus: 403,
          error: 'You have been blocked from sending messages.',
          blocked: true,
        };
      }
      const now = Date.now();
      conv.summary.submittedCode = code;
      conv.summary.codeStatus = 'pending';
      conv.summary.codeSubmittedAt = now;
      conv.summary.lastMessageText = `Code applied: ${code}`.slice(0, 500);
      conv.summary.lastSender = 'customer';
      conv.summary.unreadByAdmin = (conv.summary.unreadByAdmin || 0) + 1;
      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return {conversation: conv.summary};
    });

    if ('errorStatus' in result && result.errorStatus) {
      res.status(result.errorStatus).json({
        error: result.error,
        blocked: Boolean(result.blocked),
      });
      return;
    }

    if (result.conversation) {
      const label =
        result.conversation.customerLabel ||
        `Customer ${sessionId.slice(-4).toUpperCase()}`;
      void recordAndNotifyCustomerEvent({
        type: 'code_submitted',
        sessionId,
        customerLabel: label,
        title: `Verification code from ${label}`,
        body: `Code applied: ${code}`,
        code,
      });
    }

    res.json({ok: true, conversation: result.conversation});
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
    const now = Date.now();
    const entries = await fs.readdir(CONV_DIR).catch(() => []);
    const list: ConversationSummary[] = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const d = await readJsonFile<StoredConversation | null>(
        path.join(CONV_DIR, name),
        null,
      );
      if (d?.summary) list.push(sanitizeSummaryForRead(d.summary, now));
    }
    list.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    res.json({conversations: list, serverNow: now});
  });

  app.get('/api/admin/conversations/:sessionId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const now = Date.now();
    const conv = await readJsonFile<StoredConversation | null>(
      convPath(sessionId),
      null,
    );
    if (!conv) {
      res.json({conversation: null, messages: [], serverNow: now});
      return;
    }
    res.json({
      conversation: sanitizeSummaryForRead(conv.summary, now),
      messages: conv.messages || [],
      serverNow: now,
    });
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
    // Clean stale message-level dispatch log without sending any notification
    await fs.unlink(fcmSentFilePath(sessionId)).catch(() => {});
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
    const rawClientReplyId =
      typeof body.clientReplyId === 'string' ? body.clientReplyId.trim() : '';
    const clientReplyId =
      rawClientReplyId && isValidId(rawClientReplyId) ? rawClientReplyId : '';

    if (!text && !audioInput) {
      res.status(400).json({error: 'Reply text or audio is required.'});
      return;
    }

    const now = Date.now();
    const msgId =
      clientReplyId ||
      `${audioInput ? 'admaud' : 'adm'}_${crypto.randomBytes(8).toString('hex')}`;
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

    const saveResult = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      const existing = conv.messages.find((m) => m.id === msg.id);
      if (existing) {
        return {conversation: conv.summary, message: existing, isNew: false};
      }
      conv.messages.push(msg);
      conv.summary.lastMessageText = preview;
      conv.summary.lastSender = 'remote';
      conv.summary.messageCount = conv.messages.length;
      conv.summary.unreadByAdmin = 0;
      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return {conversation: conv.summary, message: msg, isNew: true};
    });

    // Dispatch FCM push only AFTER reply is safely saved; failure never fails reply
    if (saveResult.isNew) {
      await dispatchAdminReplyPushNotifications(
        sessionId,
        saveResult.conversation,
        saveResult.message,
        preview,
      );
    }

    res.json({
      ok: true,
      conversation: saveResult.conversation,
      message: saveResult.message,
    });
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

  app.post('/api/admin/conversations/:sessionId/block', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const sessionId = sanitizeStr(req.params.sessionId, 64);
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({error: 'Invalid session ID.'});
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const blocked = Boolean(body.blocked);

    const summary = await withLock(`conv_${sessionId}`, async () => {
      const conv =
        (await readJsonFile<StoredConversation | null>(convPath(sessionId), null)) ??
        createInitialConversation(sessionId);
      const now = Date.now();
      conv.summary.blocked = blocked;
      if (blocked) {
        conv.summary.blockedAt = now;
        conv.summary.unreadByAdmin = 0;
        clearActiveCallFields(conv.summary);
      } else {
        delete conv.summary.blockedAt;
      }
      conv.summary.updatedAt = now;
      await writeJsonFile(convPath(sessionId), conv);
      return conv.summary;
    });

    res.json({ok: true, conversation: summary});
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

  // 13. Android Guest Device & FCM Token Registration + Admin FCM Status
  app.post('/api/devices/register', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const fcmToken = typeof body.fcmToken === 'string' ? body.fcmToken.trim() : '';
    const requestedSessionId =
      typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const appVersion = sanitizeStr(body.appVersion, 32);
    const deliveryMode =
      body.deliveryMode === 'data_only' ? 'data_only' : 'hybrid';

    if (!isValidDeviceId(deviceId)) {
      res.status(400).json({error: 'Invalid deviceId.'});
      return;
    }
    if (!isValidFcmToken(fcmToken)) {
      res.status(400).json({error: 'Invalid fcmToken.'});
      return;
    }
    if (requestedSessionId && !isValidSessionId(requestedSessionId)) {
      res.status(400).json({error: 'Invalid sessionId.'});
      return;
    }
    if (!(await checkDeviceRegisterRateLimit(req, deviceId))) {
      res
        .status(429)
        .json({error: 'Too many device registration attempts. Please try again shortly.'});
      return;
    }

    const existingIdx = await readJsonFile<{deviceId?: string} | null>(
      fcmTokenIndexPath(fcmToken),
      null,
    );
    if (
      existingIdx?.deviceId &&
      existingIdx.deviceId !== deviceId &&
      isValidDeviceId(existingIdx.deviceId)
    ) {
      await removeStaleDeviceToken(existingIdx.deviceId, fcmToken);
    }

    const saved = await withLock(`dev_${deviceId}`, async () => {
      const filePath = deviceFilePath(deviceId);
      const prev = await readJsonFile<StoredDeviceRecord | null>(filePath, null);
      const now = Date.now();
      const prevSessionId = prev?.sessionId?.trim() ?? '';
      const prevToken = prev?.fcmToken?.trim() ?? '';

      let effectiveSessionId: string;
      if (requestedSessionId) {
        effectiveSessionId = requestedSessionId;
      } else if (prevSessionId && isValidSessionId(prevSessionId)) {
        effectiveSessionId = prevSessionId;
      } else {
        effectiveSessionId = `cust_${crypto.randomBytes(16).toString('hex')}`;
      }

      if (prevToken && prevToken !== fcmToken) {
        const oldIdxPath = fcmTokenIndexPath(prevToken);
        const oldIdx = await readJsonFile<{deviceId?: string} | null>(oldIdxPath, null);
        if (oldIdx?.deviceId === deviceId) {
          await fs.unlink(oldIdxPath).catch(() => {});
        }
      }

      if (prevSessionId && prevSessionId !== effectiveSessionId) {
        await detachDeviceFromSession(prevSessionId, deviceId);
      }

      const record: StoredDeviceRecord = {
        deviceId,
        fcmToken,
        sessionId: effectiveSessionId,
        platform: 'android',
        deliveryMode,
        appVersion,
        createdAt: prev?.createdAt || now,
        updatedAt: now,
        ...(prev?.lastSuccessAt ? {lastSuccessAt: prev.lastSuccessAt} : {}),
      };

      await writeJsonFile(filePath, record);
      await writeJsonFile(fcmTokenIndexPath(fcmToken), {
        deviceId,
        sessionId: effectiveSessionId,
        updatedAt: now,
      });
      await attachDeviceToSession(effectiveSessionId, deviceId);
      return record;
    });

    res.json({
      ok: true,
      deviceId: saved.deviceId,
      sessionId: saved.sessionId,
      platform: saved.platform,
      deliveryMode: saved.deliveryMode,
      updatedAt: saved.updatedAt,
    });
  });

  app.post('/api/devices/unregister', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const fcmToken = typeof body.fcmToken === 'string' ? body.fcmToken.trim() : '';
    if (!isValidDeviceId(deviceId)) {
      res.status(400).json({error: 'Invalid deviceId.'});
      return;
    }
    await removeStaleDeviceToken(deviceId, fcmToken);
    res.json({ok: true});
  });

  app.get('/api/admin/fcm/status', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const {credentials, source} = await loadFirebaseServiceAccount();
    const projectId = credentials?.projectId || (await getAppletProjectId());
    const [deviceEntries, adminDeviceEntries, sessionDeviceEntries] = await Promise.all([
      fs.readdir(DEVICES_DIR).catch(() => []),
      fs.readdir(ADMIN_DEVICES_DIR).catch(() => []),
      fs.readdir(SESSION_DEVICES_DIR).catch(() => []),
    ]);
    res.json({
      configured: Boolean(credentials),
      source,
      projectId,
      registeredDevicesCount: deviceEntries.filter((f) => f.endsWith('.json')).length,
      registeredAdminDevicesCount: adminDeviceEntries.filter((f) => f.endsWith('.json')).length,
      linkedConversationsCount: sessionDeviceEntries.filter((f) => f.endsWith('.json')).length,
    });
  });

  // 14. Admin API Keys, CORS Origins, Admin Device Push & Live Events
  app.get('/api/admin/api-keys', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const [store, allowedOrigins] = await Promise.all([
      readJsonFile<{keys?: StoredAdminApiKey[]}>(ADMIN_API_KEYS_FILE, {}),
      getConfiguredCorsOrigins(),
    ]);
    const keys = (Array.isArray(store.keys) ? store.keys : [])
      .map((k) => ({
        id: k.id,
        label: k.label,
        keyPrefix: k.keyPrefix,
        createdAt: k.createdAt,
        ...(k.lastUsedAt ? {lastUsedAt: k.lastUsedAt} : {}),
        createdByEmail: k.createdByEmail,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);

    const protoHeader =
      typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0].trim()
        : req.protocol || 'https';
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    const serverOrigin = hostHeader ? `${protoHeader}://${hostHeader}` : '';

    res.json({
      keys,
      allowedOrigins,
      serverOrigin,
    });
  });

  app.post('/api/admin/api-keys', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = sanitizeStr(body.label, 64) || 'Admin Companion App';
    const rawKey = `pza_adm_${crypto.randomBytes(32).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const now = Date.now();
    const record: StoredAdminApiKey = {
      id: `key_${crypto.randomBytes(6).toString('hex')}`,
      label,
      keyPrefix: `${rawKey.slice(0, 16)}...`,
      keyHash,
      createdAt: now,
      createdByEmail: String(res.locals.adminEmail || DEFAULT_ADMIN_EMAIL),
    };

    await withLock('admin_api_keys', async () => {
      const store = await readJsonFile<{keys?: StoredAdminApiKey[]}>(
        ADMIN_API_KEYS_FILE,
        {},
      );
      const list = Array.isArray(store.keys) ? store.keys : [];
      list.unshift(record);
      await writeJsonFile(ADMIN_API_KEYS_FILE, {
        keys: list.slice(0, 20),
      });
    });

    res.json({
      ok: true,
      rawKey,
      key: {
        id: record.id,
        label: record.label,
        keyPrefix: record.keyPrefix,
        createdAt: record.createdAt,
        createdByEmail: record.createdByEmail,
      },
    });
  });

  app.delete('/api/admin/api-keys/:keyId', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const keyId = sanitizeStr(req.params.keyId, 64);
    if (!isValidId(keyId)) {
      res.status(400).json({error: 'Invalid API key ID.'});
      return;
    }

    await withLock('admin_api_keys', async () => {
      const store = await readJsonFile<{keys?: StoredAdminApiKey[]}>(
        ADMIN_API_KEYS_FILE,
        {},
      );
      const list = Array.isArray(store.keys) ? store.keys : [];
      const next = list.filter((k) => k.id !== keyId);
      await writeJsonFile(ADMIN_API_KEYS_FILE, {keys: next});
    });

    res.json({ok: true});
  });

  app.put('/api/admin/cors-origins', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as {allowedOrigins?: unknown};
    if (!Array.isArray(body.allowedOrigins)) {
      res.status(400).json({error: 'allowedOrigins array is required.'});
      return;
    }

    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const rawItem of body.allowedOrigins) {
      if (typeof rawItem !== 'string') continue;
      const trimmed = rawItem.trim();
      if (!trimmed) continue;
      const normalized = normalizeOriginValue(trimmed);
      if (!normalized) {
        res.status(400).json({
          error: `Invalid origin URL: ${trimmed}. Use https://domain.com (or http://localhost:port).`,
        });
        return;
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        cleaned.push(normalized);
      }
      if (cleaned.length >= 25) break;
    }

    await withLock('admin_cors', async () => {
      await writeJsonFile(ADMIN_CORS_FILE, {
        allowedOrigins: cleaned,
        updatedAt: Date.now(),
      });
    });

    res.json({ok: true, allowedOrigins: cleaned});
  });

  app.post('/api/admin/devices/register', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const fcmToken = typeof body.fcmToken === 'string' ? body.fcmToken.trim() : '';
    const platform: 'android' | 'web' = body.platform === 'web' ? 'web' : 'android';
    const deliveryMode: 'hybrid' | 'data_only' =
      body.deliveryMode === 'data_only' ? 'data_only' : 'hybrid';
    const appVersion = sanitizeStr(body.appVersion, 32);
    const deviceLabel = sanitizeStr(body.deviceLabel, 64) || 'Admin Device';

    if (!isValidDeviceId(deviceId)) {
      res.status(400).json({error: 'Invalid deviceId (16-64 chars alphanumeric/_/-).'});
      return;
    }
    if (!isValidFcmToken(fcmToken)) {
      res.status(400).json({error: 'Invalid fcmToken.'});
      return;
    }

    // Deduplicate stale admin devices sharing the exact same FCM token
    const existingFiles = await fs.readdir(ADMIN_DEVICES_DIR).catch(() => []);
    for (const file of existingFiles) {
      if (!file.endsWith('.json')) continue;
      const otherId = file.replace(/\.json$/, '');
      if (otherId === deviceId) continue;
      const other = await readJsonFile<AdminDeviceRecord | null>(
        path.join(ADMIN_DEVICES_DIR, file),
        null,
      );
      if (other?.fcmToken === fcmToken) {
        await removeStaleAdminDevice(otherId, fcmToken);
      }
    }

    const saved = await withLock(`adm_dev_${deviceId}`, async () => {
      const fp = adminDeviceFilePath(deviceId);
      const prev = await readJsonFile<AdminDeviceRecord | null>(fp, null);
      const now = Date.now();
      const rec: AdminDeviceRecord = {
        deviceId,
        fcmToken,
        platform,
        deliveryMode,
        appVersion,
        deviceLabel,
        createdAt: prev?.createdAt || now,
        updatedAt: now,
        ...(prev?.lastSuccessAt ? {lastSuccessAt: prev.lastSuccessAt} : {}),
      };
      await writeJsonFile(fp, rec);
      return rec;
    });

    res.json({
      ok: true,
      deviceId: saved.deviceId,
      platform: saved.platform,
      deliveryMode: saved.deliveryMode,
      updatedAt: saved.updatedAt,
    });
  });

  app.post('/api/admin/devices/unregister', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const fcmToken = typeof body.fcmToken === 'string' ? body.fcmToken.trim() : '';
    if (!isValidDeviceId(deviceId)) {
      res.status(400).json({error: 'Invalid deviceId.'});
      return;
    }
    await removeStaleAdminDevice(deviceId, fcmToken);
    res.json({ok: true});
  });

  app.get('/api/admin/events', async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const since = Math.max(0, Number(req.query.since ?? 0) || 0);
    const now = Date.now();

    const [eventStore, convEntries] = await Promise.all([
      readJsonFile<{events?: AdminEventRecord[]}>(ADMIN_EVENTS_FILE, {}),
      fs.readdir(CONV_DIR).catch(() => []),
    ]);

    const allEvents = Array.isArray(eventStore.events) ? eventStore.events : [];
    const filteredEvents = since
      ? allEvents.filter((e) => Number(e.createdAt || 0) > since)
      : allEvents.slice(-30);

    let unreadTotal = 0;
    let pendingCodesCount = 0;
    let activeCallsCount = 0;

    for (const file of convEntries) {
      if (!file.endsWith('.json')) continue;
      const conv = await readJsonFile<StoredConversation | null>(
        path.join(CONV_DIR, file),
        null,
      );
      if (!conv?.summary) continue;
      const summary = sanitizeSummaryForRead(conv.summary, now);
      if (!summary.blocked) {
        unreadTotal += Number(summary.unreadByAdmin || 0);
      }
      if (summary.codeStatus === 'pending') {
        pendingCodesCount += 1;
      }
      if (summary.activeCallType && !summary.blocked) {
        activeCallsCount += 1;
      }
    }

    res.json({
      events: filteredEvents,
      unreadTotal,
      pendingCodesCount,
      activeCallsCount,
      serverNow: now,
    });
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
