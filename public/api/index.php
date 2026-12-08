<?php
declare(strict_types=1);

/**
 * Self-hosted PHP API & Media Storage Backend for Shared Hosting (public_html/api/index.php).
 * Stores all conversations, messages, auto-replies, branding, video gallery,
 * PWA install stats, audio voice notes, and video files directly on hosting disk.
 * 24-hour auto-deletion is permanently disabled.
 */

const DEFAULT_ADMIN_EMAIL = 'waskuroni59@gmail.com';
const FIREBASE_WEB_API_KEY = 'AIzaSyAB-vZvq4myHSYHX_BFQOGqhmaradmQg4M';
const FIREBASE_PROJECT_ID = 'gen-lang-client-0798809632';
const DATA_DIR = __DIR__ . '/data';
const ADMIN_AUTH_FILE = DATA_DIR . '/admin-auth.json';
const ADMIN_API_KEYS_FILE = DATA_DIR . '/admin-api-keys.json';
const ADMIN_CORS_FILE = DATA_DIR . '/admin-cors.json';
const ADMIN_EVENTS_FILE = DATA_DIR . '/admin-events.json';
const API_KEY_RATE_LIMIT_FILE = DATA_DIR . '/.api_key_rate_limit.json';
const APK_CONFIG_FILE = DATA_DIR . '/apk_config.json';
const KEYWORD_REPLIES_FILE = DATA_DIR . '/keyword_replies.json';
const MEDIA_DIR = DATA_DIR . '/media';
const CONV_DIR = DATA_DIR . '/conversations';
const SEQ_DIR = DATA_DIR . '/sequences';
const DEVICES_DIR = DATA_DIR . '/devices';
const ADMIN_DEVICES_DIR = DATA_DIR . '/admin_devices';
const SESSION_DEVICES_DIR = DATA_DIR . '/session_devices';
const FCM_TOKEN_INDEX_DIR = DATA_DIR . '/fcm_token_index';
const FCM_SENT_DIR = DATA_DIR . '/fcm_sent';
const TOKEN_CACHE_FILE = DATA_DIR . '/.token_cache.json';
const FCM_OAUTH_CACHE_FILE = DATA_DIR . '/.fcm_oauth_cache.json';
const FCM_RATE_LIMIT_FILE = DATA_DIR . '/.fcm_rate_limit.json';

const VALID_SEQUENCES = [
    'welcome',
    'secondReply',
    'thirdReply',
    'fourthReply',
    'afterCall',
    'repeatCall',
    'codePrompt',
    'postCodeReply',
];

function ensureStorageDirs(): void
{
    foreach ([
        DATA_DIR,
        MEDIA_DIR,
        CONV_DIR,
        SEQ_DIR,
        DEVICES_DIR,
        ADMIN_DEVICES_DIR,
        SESSION_DEVICES_DIR,
        FCM_TOKEN_INDEX_DIR,
        FCM_SENT_DIR,
    ] as $dir) {
        if (!is_dir($dir)) {
            @mkdir($dir, 0755, true);
        }
    }

    $htaccessPath = DATA_DIR . '/.htaccess';
    if (!file_exists($htaccessPath)) {
        @file_put_contents(
            $htaccessPath,
            "<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\n  Order allow,deny\n  Deny from all\n</IfModule>\n"
        );
    }

    $guardPhp = DATA_DIR . '/index.php';
    if (!file_exists($guardPhp)) {
        @file_put_contents($guardPhp, "<?php http_response_code(403); exit;\n");
    }
}

function sendJson(int $status, array $payload): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    echo json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function isValidId(string $id): bool
{
    return (bool) preg_match('/^[a-zA-Z0-9_-]{1,128}$/', $id);
}

function isValidSessionId(string $id): bool
{
    return (bool) preg_match('/^[a-zA-Z0-9_-]{16,64}$/', $id);
}

function isValidDeviceId(string $id): bool
{
    return (bool) preg_match('/^[a-zA-Z0-9_-]{16,64}$/', $id);
}

function isValidFcmToken(string $token): bool
{
    $len = strlen($token);
    if ($len < 32 || $len > 512) {
        return false;
    }
    if (preg_match('/[\s\x00-\x1F\x7F]/', $token)) {
        return false;
    }
    return (bool) preg_match('/^[a-zA-Z0-9_.:+\/=-]+$/', $token);
}

function base64UrlEncode(string $data): string
{
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function nowMs(): int
{
    return (int) round(microtime(true) * 1000);
}

function readJsonFile(string $path, $default = null)
{
    if (!is_file($path)) {
        return $default;
    }
    $fp = @fopen($path, 'rb');
    if (!$fp) {
        return $default;
    }
    @flock($fp, LOCK_SH);
    $raw = stream_get_contents($fp);
    @flock($fp, LOCK_UN);
    @fclose($fp);
    if (!is_string($raw) || $raw === '') {
        return $default;
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : $default;
}

function writeJsonFile(string $path, array $data): bool
{
    $dir = dirname($path);
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }
    $encoded = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
    if ($encoded === false) {
        return false;
    }
    $tmp = $path . '.tmp.' . bin2hex(random_bytes(4));
    $fp = @fopen($tmp, 'wb');
    if (!$fp) {
        return false;
    }
    @flock($fp, LOCK_EX);
    fwrite($fp, $encoded);
    fflush($fp);
    @flock($fp, LOCK_UN);
    fclose($fp);
    if (!@rename($tmp, $path)) {
        @unlink($tmp);
        return @file_put_contents($path, $encoded, LOCK_EX) !== false;
    }
    return true;
}

function withFileLock(string $lockName, callable $fn)
{
    $lockPath = DATA_DIR . '/.' . preg_replace('/[^a-zA-Z0-9_-]/', '_', $lockName) . '.lock';
    $fp = @fopen($lockPath, 'c+b');
    if (!$fp) {
        return $fn();
    }
    @flock($fp, LOCK_EX);
    try {
        return $fn();
    } finally {
        @flock($fp, LOCK_UN);
        @fclose($fp);
    }
}

function readJsonBody(): array
{
    $raw = file_get_contents('php://input');
    if (!is_string($raw) || trim($raw) === '') {
        return [];
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : [];
}

function getClientIpHash(): string
{
    $rawIp = (string) ($_SERVER['HTTP_X_FORWARDED_FOR'] ?? $_SERVER['REMOTE_ADDR'] ?? 'unknown');
    if (strpos($rawIp, ',') !== false) {
        $rawIp = explode(',', $rawIp)[0];
    }
    return hash('sha256', trim($rawIp));
}

function normalizeOriginValue($raw): string
{
    if (!is_string($raw)) {
        return '';
    }
    $trimmed = trim($raw);
    if ($trimmed === '' || strlen($trimmed) > 256) {
        return '';
    }
    $parts = @parse_url($trimmed);
    if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
        return '';
    }
    $proto = strtolower((string) $parts['scheme']);
    $host = strtolower((string) $parts['host']);
    $port = isset($parts['port']) ? (':' . (int) $parts['port']) : '';
    $hostWithPort = $host . $port;

    if ($proto === 'https') {
        return 'https://' . $hostWithPort;
    }
    if ($proto === 'http' && ($host === 'localhost' || $host === '127.0.0.1')) {
        return 'http://' . $hostWithPort;
    }
    if (($proto === 'capacitor' || $proto === 'ionic') && $host === 'localhost') {
        return $proto . '://' . $hostWithPort;
    }
    return '';
}

function getConfiguredCorsOrigins(): array
{
    $saved = readJsonFile(ADMIN_CORS_FILE, []);
    $raw = is_array($saved['allowedOrigins'] ?? null) ? $saved['allowedOrigins'] : [];
    $out = [];
    $seen = [];
    foreach ($raw as $item) {
        $norm = normalizeOriginValue($item);
        if ($norm !== '' && !isset($seen[$norm])) {
            $seen[$norm] = true;
            $out[] = $norm;
        }
        if (count($out) >= 25) {
            break;
        }
    }
    return $out;
}

function isOriginAllowedForCors(string $originHeader): string
{
    $normalized = normalizeOriginValue($originHeader);
    if ($normalized === '') {
        return '';
    }

    $reqHost = strtolower(trim((string) ($_SERVER['HTTP_HOST'] ?? '')));
    if ($reqHost !== '' && ($normalized === 'https://' . $reqHost || $normalized === 'http://' . $reqHost)) {
        return $normalized;
    }

    if (
        preg_match('/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/', $normalized) ||
        preg_match('/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.usercontent\.goog$/', $normalized) ||
        $normalized === 'https://aistudio.google.com' ||
        preg_match('/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:web\.app|firebaseapp\.com)$/', $normalized) ||
        preg_match('/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/', $normalized) ||
        preg_match('/^(?:capacitor|ionic):\/\/localhost$/', $normalized) ||
        preg_match('/^https:\/\/localhost(?::\d{1,5})?$/', $normalized)
    ) {
        return $normalized;
    }

    $configured = getConfiguredCorsOrigins();
    if (in_array($normalized, $configured, true)) {
        return $normalized;
    }

    return '';
}

function applyCorsHeadersIfAllowed(): void
{
    $originHeader = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
    if ($originHeader === '') {
        return;
    }
    $allowed = isOriginAllowedForCors($originHeader);
    if ($allowed !== '') {
        header('Access-Control-Allow-Origin: ' . $allowed);
        header('Vary: Origin');
        header('Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS');
        header('Access-Control-Allow-Headers: Content-Type, Authorization, X-Admin-Token, X-Admin-Api-Key, X-Media-Id, X-Chunk-Index, X-Total-Chunks, X-Mime-Type, X-File-Name');
        header('Access-Control-Max-Age: 86400');
    }
}

function extractBearerToken(): string
{
    $candidates = [];
    if (!empty($_SERVER['HTTP_X_ADMIN_API_KEY'])) {
        $candidates[] = (string) $_SERVER['HTTP_X_ADMIN_API_KEY'];
    }
    if (!empty($_SERVER['HTTP_X_ADMIN_TOKEN'])) {
        $candidates[] = (string) $_SERVER['HTTP_X_ADMIN_TOKEN'];
    }
    if (!empty($_SERVER['HTTP_AUTHORIZATION'])) {
        $candidates[] = (string) $_SERVER['HTTP_AUTHORIZATION'];
    }
    if (!empty($_SERVER['REDIRECT_HTTP_AUTHORIZATION'])) {
        $candidates[] = (string) $_SERVER['REDIRECT_HTTP_AUTHORIZATION'];
    }
    if (function_exists('getallheaders')) {
        $headers = getallheaders();
        if (is_array($headers)) {
            foreach ($headers as $k => $v) {
                $lk = strtolower((string) $k);
                if ($lk === 'authorization' || $lk === 'x-admin-token' || $lk === 'x-admin-api-key') {
                    $candidates[] = (string) $v;
                }
            }
        }
    }

    foreach ($candidates as $val) {
        $trimmed = trim($val);
        if ($trimmed === '') {
            continue;
        }
        if (stripos($trimmed, 'Bearer ') === 0) {
            return trim(substr($trimmed, 7));
        }
        return $trimmed;
    }
    return '';
}

function decodeJwtPayload(string $jwt): ?array
{
    $parts = explode('.', $jwt);
    if (count($parts) !== 3) {
        return null;
    }
    $b64 = strtr($parts[1], '-_', '+/');
    $pad = strlen($b64) % 4;
    if ($pad > 0) {
        $b64 .= str_repeat('=', 4 - $pad);
    }
    $json = base64_decode($b64, true);
    if ($json === false) {
        return null;
    }
    $data = json_decode($json, true);
    return is_array($data) ? $data : null;
}

function httpPostJson(string $url, array $body): ?array
{
    $encoded = json_encode($body);
    if ($encoded === false) {
        return null;
    }

    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
            CURLOPT_POSTFIELDS => $encoded,
            CURLOPT_TIMEOUT => 12,
        ]);
        $res = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        if (is_string($res) && $code >= 200 && $code < 300) {
            $decoded = json_decode($res, true);
            return is_array($decoded) ? $decoded : null;
        }
        return null;
    }

    $ctx = stream_context_create([
        'http' => [
            'method' => 'POST',
            'header' => "Content-Type: application/json\r\n",
            'content' => $encoded,
            'timeout' => 12,
        ],
    ]);
    $res = @file_get_contents($url, false, $ctx);
    if (!is_string($res) || $res === '') {
        return null;
    }
    $decoded = json_decode($res, true);
    return is_array($decoded) ? $decoded : null;
}

function isValidEmailAddress(string $email): bool
{
    return strlen($email) <= 160 && filter_var($email, FILTER_VALIDATE_EMAIL) !== false;
}

function getAuthorizedAdminEmails(): array
{
    $saved = readJsonFile(ADMIN_AUTH_FILE, []);
    $raw = is_array($saved['adminEmails'] ?? null) ? $saved['adminEmails'] : [];
    $out = [];
    $seen = [];
    foreach ($raw as $item) {
        if (!is_string($item)) {
            continue;
        }
        $clean = strtolower(trim($item));
        if ($clean === '' || !isValidEmailAddress($clean) || isset($seen[$clean])) {
            continue;
        }
        $seen[$clean] = true;
        $out[] = $clean;
        if (count($out) >= 5) {
            break;
        }
    }
    return count($out) > 0 ? $out : [strtolower(DEFAULT_ADMIN_EMAIL)];
}

function isApiKeyRateLimited(): bool
{
    $ipHash = getClientIpHash();
    $nowSec = time();
    $data = readJsonFile(API_KEY_RATE_LIMIT_FILE, []);
    $list = is_array($data[$ipHash] ?? null) ? $data[$ipHash] : [];
    $hits = array_filter($list, static fn($ts) => is_numeric($ts) && ($nowSec - (int) $ts) < 60);
    return count($hits) >= 20;
}

function recordFailedApiKeyAttempt(): void
{
    $ipHash = getClientIpHash();
    $nowSec = time();
    withFileLock('api_key_rate', function () use ($ipHash, $nowSec) {
        $all = readJsonFile(API_KEY_RATE_LIMIT_FILE, []);
        $cleaned = [];
        foreach ($all as $k => $list) {
            if (!is_array($list)) {
                continue;
            }
            $recent = array_values(array_filter($list, static fn($ts) => is_numeric($ts) && ($nowSec - (int) $ts) < 60));
            if (count($recent) > 0) {
                $cleaned[$k] = $recent;
            }
        }
        $cleaned[$ipHash] = array_merge($cleaned[$ipHash] ?? [], [$nowSec]);
        writeJsonFile(API_KEY_RATE_LIMIT_FILE, $cleaned);
    });
}

function verifyAdminApiKey(string $rawKey): ?array
{
    if (!preg_match('/^pza_adm_[a-f0-9]{64}$/', $rawKey)) {
        recordFailedApiKeyAttempt();
        return null;
    }
    $candidateHash = hash('sha256', $rawKey);
    $data = readJsonFile(ADMIN_API_KEYS_FILE, []);
    $keys = is_array($data['keys'] ?? null) ? $data['keys'] : [];
    $matched = null;
    foreach ($keys as $item) {
        if (!is_array($item)) {
            continue;
        }
        $storedHash = (string) ($item['keyHash'] ?? '');
        if (strlen($storedHash) === 64 && hash_equals($storedHash, $candidateHash)) {
            $matched = $item;
        }
    }
    if ($matched === null) {
        recordFailedApiKeyAttempt();
        return null;
    }

    $nowMsVal = nowMs();
    $lastUsed = (int) ($matched['lastUsedAt'] ?? 0);
    if ($lastUsed === 0 || ($nowMsVal - $lastUsed) > 60000) {
        $matchedId = (string) ($matched['id'] ?? '');
        withFileLock('admin_api_keys', function () use ($matchedId, $nowMsVal) {
            $latest = readJsonFile(ADMIN_API_KEYS_FILE, []);
            $list = is_array($latest['keys'] ?? null) ? $latest['keys'] : [];
            $changed = false;
            foreach ($list as &$entry) {
                if (is_array($entry) && ($entry['id'] ?? '') === $matchedId) {
                    $entry['lastUsedAt'] = $nowMsVal;
                    $changed = true;
                    break;
                }
            }
            if ($changed) {
                writeJsonFile(ADMIN_API_KEYS_FILE, ['keys' => $list]);
            }
        });
    }
    return $matched;
}

$GLOBALS['VERIFIED_ADMIN_EMAIL'] = '';

function requireAdmin(): void
{
    $token = extractBearerToken();
    if ($token === '') {
        sendJson(401, ['error' => 'Missing admin authorization token or API key.']);
    }

    if (strpos($token, 'pza_adm_') === 0) {
        if (isApiKeyRateLimited()) {
            sendJson(429, ['error' => 'Too many invalid API key attempts. Please wait a minute.']);
        }
        $matched = verifyAdminApiKey($token);
        if (!is_array($matched)) {
            sendJson(401, ['error' => 'Invalid or revoked Admin API Key.']);
        }
        $GLOBALS['VERIFIED_ADMIN_EMAIL'] = strtolower((string) ($matched['createdByEmail'] ?? DEFAULT_ADMIN_EMAIL));
        return;
    }

    $authorizedEmails = getAuthorizedAdminEmails();
    $tokenHash = hash('sha256', $token);
    $now = time();
    $cache = readJsonFile(TOKEN_CACHE_FILE, []);
    if (isset($cache[$tokenHash]) && is_array($cache[$tokenHash])) {
        $entry = $cache[$tokenHash];
        $cachedEmail = strtolower((string) ($entry['email'] ?? ''));
        if (
            isset($entry['exp'], $entry['email']) &&
            (int) $entry['exp'] > $now &&
            in_array($cachedEmail, $authorizedEmails, true)
        ) {
            $GLOBALS['VERIFIED_ADMIN_EMAIL'] = $cachedEmail;
            return;
        }
    }

    $url = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' . urlencode(FIREBASE_WEB_API_KEY);
    $lookup = httpPostJson($url, ['idToken' => $token]);
    if (!$lookup || empty($lookup['users']) || !is_array($lookup['users'])) {
        sendJson(401, ['error' => 'Invalid or expired admin session. Please sign in again.']);
    }

    $user = $lookup['users'][0] ?? [];
    $email = strtolower((string) ($user['email'] ?? ''));
    $verified = !empty($user['emailVerified']);
    if (!in_array($email, $authorizedEmails, true) || !$verified) {
        sendJson(403, ['error' => 'Signed-in account is not authorized as admin.']);
    }

    $jwtPayload = decodeJwtPayload($token);
    $jwtExp = isset($jwtPayload['exp']) ? (int) $jwtPayload['exp'] : ($now + 300);
    $cacheExp = min($jwtExp, $now + 300);

    withFileLock('token_cache', function () use ($tokenHash, $email, $cacheExp, $now) {
        $latest = readJsonFile(TOKEN_CACHE_FILE, []);
        $cleaned = [];
        foreach ($latest as $k => $v) {
            if (is_array($v) && isset($v['exp']) && (int) $v['exp'] > $now) {
                $cleaned[$k] = $v;
            }
        }
        $cleaned[$tokenHash] = ['email' => $email, 'exp' => $cacheExp];
        writeJsonFile(TOKEN_CACHE_FILE, $cleaned);
    });
    $GLOBALS['VERIFIED_ADMIN_EMAIL'] = $email;
}

function defaultBranding(): array
{
    return [
        'displayName' => '',
        'appName' => '',
        'logoDataUrl' => '',
        'appIconDataUrl' => '',
        'updatedAt' => nowMs(),
    ];
}

function defaultWelcomeCall(): array
{
    return [
        'enabled' => true,
        'videoId' => '',
        'videoFileName' => '',
        'videoMimeType' => 'video/mp4',
        'videoDurationSec' => 0,
        'callDurationSec' => 30,
        'ringDurationSec' => 5,
        'updatedAt' => nowMs(),
    ];
}

function defaultSequence(): array
{
    return [
        'enabled' => true,
        'messages' => [],
        'updatedAt' => nowMs(),
    ];
}

function createInitialConversation(string $sessionId): array
{
    $now = nowMs();
    return [
        'summary' => [
            'sessionId' => $sessionId,
            'customerLabel' => 'Customer ' . strtoupper(substr($sessionId, -4)),
            'lastMessageText' => '',
            'lastSender' => 'customer',
            'messageCount' => 0,
            'unreadByAdmin' => 0,
            'blocked' => false,
            'welcomeSent' => false,
            'secondReplySent' => false,
            'thirdReplySent' => false,
            'fourthReplySent' => false,
            'welcomeCallUsed' => false,
            'codePromptSent' => false,
            'postCodeReplySent' => false,
            'submittedCode' => '',
            'codeStatus' => 'none',
            'customCallVideoId' => '',
            'customCallVideoFileName' => '',
            'customCallVideoMimeType' => 'video/mp4',
            'customCallDurationMin' => 0,
            'customCallUsed' => false,
            'updatedAt' => $now,
        ],
        'messages' => [],
    ];
}

function clearActiveCallFields(array &$summary): void
{
    unset(
        $summary['activeCallType'],
        $summary['activeCallPhase'],
        $summary['activeCallStartedAt'],
        $summary['activeCallUpdatedAt']
    );
}

function sanitizeSummaryForRead(array $summary, ?int $now = null): array
{
    $refNow = $now ?? nowMs();
    $updatedAt = isset($summary['activeCallUpdatedAt']) ? (int) $summary['activeCallUpdatedAt'] : 0;
    if (!empty($summary['blocked']) || empty($summary['activeCallType']) || ($refNow - $updatedAt) > 20000) {
        clearActiveCallFields($summary);
    }
    return $summary;
}

function convFilePath(string $sessionId): string
{
    return CONV_DIR . '/' . $sessionId . '.json';
}

function loadConversation(string $sessionId): ?array
{
    $data = readJsonFile(convFilePath($sessionId), null);
    if (!is_array($data) || empty($data['summary'])) {
        return null;
    }
    if (!isset($data['messages']) || !is_array($data['messages'])) {
        $data['messages'] = [];
    }
    return $data;
}

function deleteMediaFiles(string $mediaId): void
{
    if (!isValidId($mediaId)) {
        return;
    }
    foreach ([
        MEDIA_DIR . '/' . $mediaId,
        MEDIA_DIR . '/' . $mediaId . '.meta.json',
        MEDIA_DIR . '/' . $mediaId . '.part',
    ] as $path) {
        if (is_file($path)) {
            @unlink($path);
        }
    }
}

function sanitizeApkFileName($raw): string
{
    $str = is_string($raw) ? trim($raw) : '';
    $base = basename(str_replace('\\', '/', $str));
    $clean = preg_replace('/[^a-zA-Z0-9._-]/', '_', $base) ?? '';
    $clean = trim($clean, '_');
    $clean = substr($clean, 0, 140);
    if ($clean === '') {
        return 'app-release.apk';
    }
    return str_ends_with(strtolower($clean), '.apk') ? $clean : ($clean . '.apk');
}

function defaultApkConfig(): array
{
    return [
        'enabled' => false,
        'fileId' => '',
        'fileName' => '',
        'appName' => '',
        'version' => '',
        'releaseNote' => '',
        'sizeBytes' => 0,
        'downloadCount' => 0,
        'uploadedAt' => 0,
        'updatedAt' => 0,
    ];
}

function verifyApkZipSignature(string $filePath): bool
{
    $fp = @fopen($filePath, 'rb');
    if (!$fp) {
        return false;
    }
    $bytes = fread($fp, 4);
    fclose($fp);
    return is_string($bytes) && strlen($bytes) === 4 && $bytes === "\x50\x4b\x03\x04";
}

function readNormalizedApkConfig(): array
{
    $raw = readJsonFile(APK_CONFIG_FILE, defaultApkConfig());
    $fileId = trim((string) ($raw['fileId'] ?? ''));
    $fileExists = false;
    $actualSize = max(0, (int) round((float) ($raw['sizeBytes'] ?? 0)));
    if ($fileId !== '' && isValidId($fileId)) {
        $fp = MEDIA_DIR . '/' . $fileId;
        if (is_file($fp)) {
            $fileExists = true;
            $actualSize = (int) filesize($fp);
        }
    }
    $config = [
        'enabled' => !empty($raw['enabled']),
        'fileId' => $fileExists ? $fileId : '',
        'fileName' => $fileExists ? sanitizeApkFileName($raw['fileName'] ?? '') : '',
        'appName' => mb_substr(trim((string) ($raw['appName'] ?? '')), 0, 64),
        'version' => mb_substr(trim((string) ($raw['version'] ?? '')), 0, 32),
        'releaseNote' => mb_substr(trim((string) ($raw['releaseNote'] ?? '')), 0, 400),
        'sizeBytes' => $fileExists ? $actualSize : 0,
        'downloadCount' => max(0, (int) round((float) ($raw['downloadCount'] ?? 0))),
        'uploadedAt' => max(0, (int) round((float) ($raw['uploadedAt'] ?? 0))),
        'updatedAt' => max(0, (int) round((float) ($raw['updatedAt'] ?? 0))),
    ];
    return ['config' => $config, 'fileExists' => $fileExists];
}

// =========================================================================
// FCM HTTP v1 & Guest Device Registration Helpers
// =========================================================================

function deviceFilePath(string $deviceId): string
{
    return DEVICES_DIR . '/' . $deviceId . '.json';
}

function sessionDevicesFilePath(string $sessionId): string
{
    return SESSION_DEVICES_DIR . '/' . $sessionId . '.json';
}

function fcmTokenIndexPath(string $fcmToken): string
{
    return FCM_TOKEN_INDEX_DIR . '/' . hash('sha256', $fcmToken) . '.json';
}

function fcmSentFilePath(string $sessionId): string
{
    return FCM_SENT_DIR . '/' . $sessionId . '.json';
}

function isPathInsideWebRoot(string $candidatePath): bool
{
    $realCandidate = @realpath($candidatePath);
    if ($realCandidate === false) {
        return false;
    }
    $normTarget = str_replace('\\', '/', $realCandidate);

    $webRoots = [dirname(__DIR__)];
    if (!empty($_SERVER['DOCUMENT_ROOT']) && is_string($_SERVER['DOCUMENT_ROOT'])) {
        $webRoots[] = $_SERVER['DOCUMENT_ROOT'];
    }

    foreach ($webRoots as $root) {
        $realRoot = @realpath($root);
        if ($realRoot === false) {
            continue;
        }
        $normRoot = rtrim(str_replace('\\', '/', $realRoot), '/');
        if ($normTarget === $normRoot || str_starts_with($normTarget, $normRoot . '/')) {
            return true;
        }
    }
    return false;
}

function parseValidatedServiceAccountJson(string $rawJson): ?array
{
    $decoded = json_decode($rawJson, true);
    if (!is_array($decoded)) {
        return null;
    }
    if (($decoded['type'] ?? '') !== 'service_account') {
        return null;
    }
    $clientEmail = trim((string) ($decoded['client_email'] ?? ''));
    $privateKey = (string) ($decoded['private_key'] ?? '');
    $projectId = trim((string) ($decoded['project_id'] ?? ''));
    if ($clientEmail === '' || $privateKey === '' || !str_contains($privateKey, 'PRIVATE KEY')) {
        return null;
    }
    return [
        'project_id' => $projectId !== '' ? $projectId : FIREBASE_PROJECT_ID,
        'client_email' => $clientEmail,
        'private_key' => $privateKey,
        'token_uri' => trim((string) ($decoded['token_uri'] ?? '')) ?: 'https://oauth2.googleapis.com/token',
    ];
}

function loadFirebaseServiceAccount(): array
{
    $envJson = getenv('FCM_SERVICE_ACCOUNT_JSON');
    if ((!is_string($envJson) || trim($envJson) === '') && !empty($_SERVER['FCM_SERVICE_ACCOUNT_JSON'])) {
        $envJson = (string) $_SERVER['FCM_SERVICE_ACCOUNT_JSON'];
    }
    if (is_string($envJson) && trim($envJson) !== '') {
        $parsed = parseValidatedServiceAccountJson($envJson);
        if ($parsed !== null) {
            return ['credentials' => $parsed, 'source' => 'env_json'];
        }
    }

    $candidates = [];
    $envPath = getenv('FCM_SERVICE_ACCOUNT_PATH');
    if ((!is_string($envPath) || trim($envPath) === '') && !empty($_SERVER['FCM_SERVICE_ACCOUNT_PATH'])) {
        $envPath = (string) $_SERVER['FCM_SERVICE_ACCOUNT_PATH'];
    }
    if (is_string($envPath) && trim($envPath) !== '') {
        $candidates[] = ['path' => trim($envPath), 'source' => 'env_path'];
    }

    $parentAboveWebRoot = dirname(__DIR__, 2);
    $candidates[] = ['path' => $parentAboveWebRoot . '/pingza-private/firebase-service-account.json', 'source' => 'private_dir'];
    $candidates[] = ['path' => $parentAboveWebRoot . '/private/firebase-service-account.json', 'source' => 'private_dir'];
    $candidates[] = ['path' => $parentAboveWebRoot . '/.secrets/firebase-service-account.json', 'source' => 'private_dir'];

    if (!empty($_SERVER['DOCUMENT_ROOT']) && is_string($_SERVER['DOCUMENT_ROOT'])) {
        $docParent = dirname(rtrim($_SERVER['DOCUMENT_ROOT'], '/\\'));
        $candidates[] = ['path' => $docParent . '/pingza-private/firebase-service-account.json', 'source' => 'private_dir'];
        $candidates[] = ['path' => $docParent . '/private/firebase-service-account.json', 'source' => 'private_dir'];
    }

    foreach ($candidates as $item) {
        $path = $item['path'];
        if (!is_file($path)) {
            continue;
        }
        // Strictly refuse credentials located anywhere inside public_html / webroot
        if (isPathInsideWebRoot($path)) {
            continue;
        }
        $raw = @file_get_contents($path);
        if (!is_string($raw) || $raw === '') {
            continue;
        }
        $parsed = parseValidatedServiceAccountJson($raw);
        if ($parsed !== null) {
            return ['credentials' => $parsed, 'source' => $item['source']];
        }
    }

    return ['credentials' => null, 'source' => 'missing'];
}

function getFcmAccessToken(array $sa, bool $forceRefresh = false): ?string
{
    if (!function_exists('openssl_sign')) {
        return null;
    }

    $now = time();
    if (!$forceRefresh) {
        $cached = readJsonFile(FCM_OAUTH_CACHE_FILE, []);
        if (
            is_string($cached['accessToken'] ?? null) &&
            $cached['accessToken'] !== '' &&
            ($cached['clientEmail'] ?? '') === $sa['client_email'] &&
            (int) ($cached['expiresAt'] ?? 0) > ($now + 60)
        ) {
            return $cached['accessToken'];
        }
    }

    return withFileLock('fcm_oauth', function () use ($sa, $forceRefresh) {
        $nowInner = time();
        if (!$forceRefresh) {
            $cached = readJsonFile(FCM_OAUTH_CACHE_FILE, []);
            if (
                is_string($cached['accessToken'] ?? null) &&
                $cached['accessToken'] !== '' &&
                ($cached['clientEmail'] ?? '') === $sa['client_email'] &&
                (int) ($cached['expiresAt'] ?? 0) > ($nowInner + 60)
            ) {
                return $cached['accessToken'];
            }
        }

        $header = base64UrlEncode(json_encode(['alg' => 'RS256', 'typ' => 'JWT']));
        $claims = base64UrlEncode(json_encode([
            'iss' => $sa['client_email'],
            'scope' => 'https://www.googleapis.com/auth/firebase.messaging',
            'aud' => $sa['token_uri'],
            'iat' => $nowInner,
            'exp' => $nowInner + 3600,
        ]));
        $signingInput = $header . '.' . $claims;
        $signature = '';
        $signedOk = @openssl_sign($signingInput, $signature, $sa['private_key'], OPENSSL_ALGO_SHA256);
        if (!$signedOk || $signature === '') {
            return null;
        }

        $jwt = $signingInput . '.' . base64UrlEncode($signature);
        $postBody = http_build_query([
            'grant_type' => 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            'assertion' => $jwt,
        ]);

        $resBody = null;
        $httpCode = 0;

        if (function_exists('curl_init')) {
            $ch = curl_init($sa['token_uri']);
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded'],
                CURLOPT_POSTFIELDS => $postBody,
                CURLOPT_CONNECTTIMEOUT => 3,
                CURLOPT_TIMEOUT => 5,
            ]);
            $res = curl_exec($ch);
            $httpCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
            curl_close($ch);
            if (is_string($res)) {
                $resBody = $res;
            }
        } else {
            $ctx = stream_context_create([
                'http' => [
                    'method' => 'POST',
                    'header' => "Content-Type: application/x-www-form-urlencoded\r\n",
                    'content' => $postBody,
                    'timeout' => 5,
                    'ignore_errors' => true,
                ],
            ]);
            $res = @file_get_contents($sa['token_uri'], false, $ctx);
            if (is_string($res)) {
                $resBody = $res;
                $httpCode = 200;
            }
        }

        if (!is_string($resBody) || $httpCode < 200 || $httpCode >= 300) {
            return null;
        }
        $decoded = json_decode($resBody, true);
        $accessToken = is_string($decoded['access_token'] ?? null) ? $decoded['access_token'] : '';
        if ($accessToken === '') {
            return null;
        }
        $expiresIn = max(120, (int) ($decoded['expires_in'] ?? 3600));
        writeJsonFile(FCM_OAUTH_CACHE_FILE, [
            'clientEmail' => $sa['client_email'],
            'accessToken' => $accessToken,
            'expiresAt' => $nowInner + $expiresIn,
        ]);
        return $accessToken;
    });
}

function attachDeviceToSession(string $sessionId, string $deviceId): void
{
    if (!isValidSessionId($sessionId) || !isValidDeviceId($deviceId)) {
        return;
    }
    withFileLock('sdev_' . $sessionId, function () use ($sessionId, $deviceId) {
        $path = sessionDevicesFilePath($sessionId);
        $data = readJsonFile($path, ['sessionId' => $sessionId, 'deviceIds' => [], 'updatedAt' => nowMs()]);
        $ids = is_array($data['deviceIds'] ?? null) ? $data['deviceIds'] : [];
        $cleaned = [];
        foreach ($ids as $id) {
            if (is_string($id) && isValidDeviceId($id) && $id !== $deviceId) {
                $cleaned[] = $id;
            }
        }
        $cleaned[] = $deviceId;
        // Keep up to 20 most recent device links per conversation
        if (count($cleaned) > 20) {
            $cleaned = array_slice($cleaned, -20);
        }
        writeJsonFile($path, [
            'sessionId' => $sessionId,
            'deviceIds' => array_values($cleaned),
            'updatedAt' => nowMs(),
        ]);
    });
}

function detachDeviceFromSession(string $sessionId, string $deviceId): void
{
    if (!isValidSessionId($sessionId) || !isValidDeviceId($deviceId)) {
        return;
    }
    withFileLock('sdev_' . $sessionId, function () use ($sessionId, $deviceId) {
        $path = sessionDevicesFilePath($sessionId);
        $data = readJsonFile($path, null);
        if (!is_array($data)) {
            return;
        }
        $ids = is_array($data['deviceIds'] ?? null) ? $data['deviceIds'] : [];
        $next = array_values(array_filter($ids, static fn($id) => is_string($id) && $id !== $deviceId));
        if (count($next) === 0) {
            @unlink($path);
        } else {
            writeJsonFile($path, [
                'sessionId' => $sessionId,
                'deviceIds' => $next,
                'updatedAt' => nowMs(),
            ]);
        }
    });
}

function removeStaleDeviceToken(string $deviceId, string $expectedToken = ''): void
{
    if (!isValidDeviceId($deviceId)) {
        return;
    }
    withFileLock('dev_' . $deviceId, function () use ($deviceId, $expectedToken) {
        $path = deviceFilePath($deviceId);
        $rec = readJsonFile($path, null);
        if (!is_array($rec)) {
            return;
        }
        $currentToken = (string) ($rec['fcmToken'] ?? '');
        if ($expectedToken !== '' && $currentToken !== '' && $currentToken !== $expectedToken) {
            return;
        }
        $linkedSession = (string) ($rec['sessionId'] ?? '');
        if ($currentToken !== '') {
            $idxPath = fcmTokenIndexPath($currentToken);
            $idx = readJsonFile($idxPath, null);
            if (is_array($idx) && ($idx['deviceId'] ?? '') === $deviceId) {
                @unlink($idxPath);
            }
        }
        @unlink($path);
        if ($linkedSession !== '') {
            detachDeviceFromSession($linkedSession, $deviceId);
        }
    });
}

function checkDeviceRegisterRateLimit(string $deviceId): bool
{
    $ip = trim((string) ($_SERVER['REMOTE_ADDR'] ?? 'unknown'));
    $ipKey = 'ip_' . hash('sha256', $ip);
    $devKey = 'dev_' . $deviceId;
    $now = time();

    return (bool) withFileLock('fcm_rate', function () use ($ipKey, $devKey, $now) {
        $all = readJsonFile(FCM_RATE_LIMIT_FILE, []);
        $cleaned = [];
        foreach ($all as $k => $timestamps) {
            if (!is_array($timestamps)) {
                continue;
            }
            $recent = array_values(array_filter($timestamps, static fn($ts) => is_int($ts) && ($now - $ts) < 60));
            if (count($recent) > 0) {
                $cleaned[$k] = $recent;
            }
        }

        $ipHits = $cleaned[$ipKey] ?? [];
        $devHits = $cleaned[$devKey] ?? [];
        if (count($ipHits) >= 30 || count($devHits) >= 15) {
            writeJsonFile(FCM_RATE_LIMIT_FILE, $cleaned);
            return false;
        }

        $ipHits[] = $now;
        $devHits[] = $now;
        $cleaned[$ipKey] = $ipHits;
        $cleaned[$devKey] = $devHits;
        writeJsonFile(FCM_RATE_LIMIT_FILE, $cleaned);
        return true;
    });
}

function collectActiveDevicesForSession(string $sessionId): array
{
    $sdev = readJsonFile(sessionDevicesFilePath($sessionId), null);
    if (!is_array($sdev) || empty($sdev['deviceIds']) || !is_array($sdev['deviceIds'])) {
        return [];
    }

    $targetsByToken = [];
    foreach ($sdev['deviceIds'] as $deviceId) {
        if (!is_string($deviceId) || !isValidDeviceId($deviceId)) {
            continue;
        }
        $rec = readJsonFile(deviceFilePath($deviceId), null);
        if (!is_array($rec)) {
            detachDeviceFromSession($sessionId, $deviceId);
            continue;
        }
        if (($rec['sessionId'] ?? '') !== $sessionId) {
            detachDeviceFromSession($sessionId, $deviceId);
            continue;
        }
        $token = (string) ($rec['fcmToken'] ?? '');
        if (!isValidFcmToken($token)) {
            continue;
        }
        $updatedAt = (int) ($rec['updatedAt'] ?? 0);
        if (!isset($targetsByToken[$token]) || $updatedAt >= $targetsByToken[$token]['updatedAt']) {
            $targetsByToken[$token] = [
                'deviceId' => $deviceId,
                'fcmToken' => $token,
                'deliveryMode' => ($rec['deliveryMode'] ?? 'hybrid') === 'data_only' ? 'data_only' : 'hybrid',
                'updatedAt' => $updatedAt,
            ];
        }
    }
    return array_values($targetsByToken);
}

function isFcmPermanentTokenError(int $httpCode, array $errorPayload): bool
{
    $err = is_array($errorPayload['error'] ?? null) ? $errorPayload['error'] : [];
    $status = strtoupper((string) ($err['status'] ?? ''));
    $message = strtolower((string) ($err['message'] ?? ''));
    $errorCodes = [];
    if (is_array($err['details'] ?? null)) {
        foreach ($err['details'] as $detail) {
            if (is_array($detail) && !empty($detail['errorCode'])) {
                $errorCodes[] = strtoupper((string) $detail['errorCode']);
            }
        }
    }

    if (in_array('UNREGISTERED', $errorCodes, true) || $status === 'NOT_FOUND' || $httpCode === 404) {
        return true;
    }
    if (in_array('SENDER_ID_MISMATCH', $errorCodes, true)) {
        return true;
    }
    if (
        (in_array('INVALID_ARGUMENT', $errorCodes, true) || $status === 'INVALID_ARGUMENT') &&
        (str_contains($message, 'registration token') || str_contains($message, 'not a valid fcm'))
    ) {
        return true;
    }
    return false;
}

function sendSingleFcmV1Message(string $projectId, string $accessToken, array $payload): array
{
    $url = 'https://fcm.googleapis.com/v1/projects/' . rawurlencode($projectId) . '/messages:send';
    $encoded = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    if ($encoded === false) {
        return ['ok' => false, 'httpCode' => 0, 'body' => []];
    }

    $resBody = '';
    $httpCode = 0;

    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER => [
                'Authorization: Bearer ' . $accessToken,
                'Content-Type: application/json; charset=utf-8',
            ],
            CURLOPT_POSTFIELDS => $encoded,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_TIMEOUT => 5,
        ]);
        $raw = curl_exec($ch);
        $httpCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        if (is_string($raw)) {
            $resBody = $raw;
        }
    } else {
        $ctx = stream_context_create([
            'http' => [
                'method' => 'POST',
                'header' => "Authorization: Bearer {$accessToken}\r\nContent-Type: application/json; charset=utf-8\r\n",
                'content' => $encoded,
                'timeout' => 5,
                'ignore_errors' => true,
            ],
        ]);
        $raw = @file_get_contents($url, false, $ctx);
        if (is_string($raw)) {
            $resBody = $raw;
            $httpCode = 200;
            if (isset($http_response_header) && is_array($http_response_header)) {
                foreach ($http_response_header as $hdr) {
                    if (preg_match('/^HTTP\/\S+\s+(\d{3})/', $hdr, $hm)) {
                        $httpCode = (int) $hm[1];
                        break;
                    }
                }
            }
        }
    }

    $decoded = json_decode($resBody, true);
    return [
        'ok' => $httpCode >= 200 && $httpCode < 300,
        'httpCode' => $httpCode,
        'body' => is_array($decoded) ? $decoded : [],
    ];
}

function dispatchAdminReplyPushNotifications(
    string $sessionId,
    array $convSummary,
    array $msg,
    string $previewText
): void {
    try {
        $targets = collectActiveDevicesForSession($sessionId);
        if (count($targets) === 0) {
            return;
        }

        $saResult = loadFirebaseServiceAccount();
        $sa = $saResult['credentials'];
        if (!is_array($sa)) {
            return;
        }

        $msgId = (string) ($msg['id'] ?? '');
        if ($msgId === '') {
            return;
        }

        // Duplicate notification guard per (sessionId, msgId, deviceId)
        $targetsToSend = withFileLock('fcmsent_' . $sessionId, function () use ($sessionId, $msgId, $targets) {
            $sentPath = fcmSentFilePath($sessionId);
            $log = readJsonFile($sentPath, []);
            $existingEntry = is_array($log[$msgId] ?? null) ? $log[$msgId] : ['deviceIds' => [], 'sentAt' => nowMs()];
            $alreadySentDevices = is_array($existingEntry['deviceIds'] ?? null) ? $existingEntry['deviceIds'] : [];

            $pending = [];
            $nextDeviceIds = $alreadySentDevices;
            foreach ($targets as $t) {
                if (in_array($t['deviceId'], $alreadySentDevices, true)) {
                    continue;
                }
                $pending[] = $t;
                $nextDeviceIds[] = $t['deviceId'];
            }

            if (count($pending) > 0) {
                $log[$msgId] = [
                    'deviceIds' => array_values(array_unique($nextDeviceIds)),
                    'sentAt' => nowMs(),
                ];
                if (count($log) > 200) {
                    $log = array_slice($log, -200, null, true);
                }
                writeJsonFile($sentPath, $log);
            }
            return $pending;
        });

        if (!is_array($targetsToSend) || count($targetsToSend) === 0) {
            return;
        }

        $accessToken = getFcmAccessToken($sa, false);
        if (!is_string($accessToken) || $accessToken === '') {
            return;
        }

        $branding = readJsonFile(DATA_DIR . '/branding.json', defaultBranding());
        $senderName = trim((string) ($branding['displayName'] ?? ''))
            ?: trim((string) ($branding['appName'] ?? ''))
            ?: 'Pingza';
        $customerLabel = (string) ($convSummary['customerLabel'] ?? ('Customer ' . strtoupper(substr($sessionId, -4))));
        $isAudio = !empty($msg['audio']);
        $bodyPreview = trim($previewText) !== '' ? mb_substr(trim($previewText), 0, 240) : 'New message received';
        $audioUrl = $isAudio ? (string) ($msg['audio']['url'] ?? '') : '';

        $dataMap = [
            'type' => 'admin_reply',
            'messageId' => $msgId,
            'sessionId' => $sessionId,
            'customerLabel' => $customerLabel,
            'sender' => 'remote',
            'senderName' => mb_substr($senderName, 0, 64),
            'messageKind' => $isAudio ? 'audio' : 'text',
            'preview' => $bodyPreview,
            'audioUrl' => $audioUrl,
            'timestamp' => (string) ($msg['timestamp'] ?? nowMs()),
            'clickAction' => 'OPEN_CHAT',
        ];

        $retriedOauth = false;
        foreach ($targetsToSend as $target) {
            $messagePayload = [
                'token' => $target['fcmToken'],
                'data' => $dataMap,
                'android' => [
                    'priority' => 'HIGH',
                    'ttl' => '2419200s',
                ],
            ];

            // Default hybrid mode: includes notification + android.notification so background/killed Android
            // reliably displays the push AND foreground/tap receives full data payload.
            if ($target['deliveryMode'] !== 'data_only') {
                $messagePayload['notification'] = [
                    'title' => mb_substr($senderName, 0, 64),
                    'body' => $bodyPreview,
                ];
                $messagePayload['android']['notification'] = [
                    'channel_id' => 'pingza_messages',
                    'tag' => 'reply_' . $msgId,
                    'sound' => 'default',
                    'default_vibrate_timings' => true,
                    'notification_priority' => 'PRIORITY_HIGH',
                    'click_action' => 'OPEN_CHAT',
                ];
            }

            $res = sendSingleFcmV1Message($sa['project_id'], $accessToken, ['message' => $messagePayload]);

            if (!$res['ok'] && $res['httpCode'] === 401 && !$retriedOauth) {
                $retriedOauth = true;
                $refreshed = getFcmAccessToken($sa, true);
                if (is_string($refreshed) && $refreshed !== '') {
                    $accessToken = $refreshed;
                    $res = sendSingleFcmV1Message($sa['project_id'], $accessToken, ['message' => $messagePayload]);
                }
            }

            if ($res['ok']) {
                withFileLock('dev_' . $target['deviceId'], function () use ($target) {
                    $rec = readJsonFile(deviceFilePath($target['deviceId']), null);
                    if (is_array($rec) && ($rec['fcmToken'] ?? '') === $target['fcmToken']) {
                        $rec['lastSuccessAt'] = nowMs();
                        unset($rec['lastError'], $rec['lastErrorAt']);
                        writeJsonFile(deviceFilePath($target['deviceId']), $rec);
                    }
                });
            } elseif (isFcmPermanentTokenError((int) $res['httpCode'], $res['body'])) {
                removeStaleDeviceToken($target['deviceId'], $target['fcmToken']);
            } else {
                $errMsg = (string) ($res['body']['error']['message'] ?? ('HTTP ' . $res['httpCode']));
                withFileLock('dev_' . $target['deviceId'], function () use ($target, $errMsg) {
                    $rec = readJsonFile(deviceFilePath($target['deviceId']), null);
                    if (is_array($rec) && ($rec['fcmToken'] ?? '') === $target['fcmToken']) {
                        $rec['lastError'] = mb_substr($errMsg, 0, 200);
                        $rec['lastErrorAt'] = nowMs();
                        writeJsonFile(deviceFilePath($target['deviceId']), $rec);
                    }
                });
            }
        }
    } catch (\Throwable $e) {
        // Notification errors must never interrupt Admin reply flow
    }
}

function adminDeviceFilePath(string $deviceId): string
{
    return ADMIN_DEVICES_DIR . '/' . $deviceId . '.json';
}

function removeStaleAdminDevice(string $deviceId, string $expectedToken = ''): void
{
    if (!isValidDeviceId($deviceId)) {
        return;
    }
    withFileLock('adm_dev_' . $deviceId, function () use ($deviceId, $expectedToken) {
        $fp = adminDeviceFilePath($deviceId);
        $rec = readJsonFile($fp, null);
        if (!is_array($rec)) {
            return;
        }
        $currentToken = (string) ($rec['fcmToken'] ?? '');
        if ($expectedToken !== '' && $currentToken !== '' && $currentToken !== $expectedToken) {
            return;
        }
        @unlink($fp);
    });
}

function recordAndNotifyCustomerEvent(array $eventInput): void
{
    try {
        $event = array_merge($eventInput, [
            'id' => 'evt_' . bin2hex(random_bytes(8)),
            'createdAt' => nowMs(),
        ]);

        withFileLock('admin_events', function () use ($event) {
            $store = readJsonFile(ADMIN_EVENTS_FILE, []);
            $list = is_array($store['events'] ?? null) ? $store['events'] : [];
            $list[] = $event;
            if (count($list) > 100) {
                $list = array_slice($list, -100);
            }
            writeJsonFile(ADMIN_EVENTS_FILE, ['events' => $list]);
        });

        $files = glob(ADMIN_DEVICES_DIR . '/*.json') ?: [];
        $targets = [];
        $seenTokens = [];
        foreach ($files as $file) {
            $rec = readJsonFile($file, null);
            if (!is_array($rec)) {
                continue;
            }
            $fcmToken = (string) ($rec['fcmToken'] ?? '');
            if (!isValidFcmToken($fcmToken) || isset($seenTokens[$fcmToken])) {
                continue;
            }
            $seenTokens[$fcmToken] = true;
            $targets[] = $rec;
        }

        if (count($targets) === 0) {
            return;
        }

        $saResult = loadFirebaseServiceAccount();
        $sa = $saResult['credentials'];
        if (!is_array($sa)) {
            return;
        }

        $accessToken = getFcmAccessToken($sa, false);
        if (!is_string($accessToken) || $accessToken === '') {
            return;
        }

        $title = mb_substr((string) ($event['title'] ?? 'Customer Alert'), 0, 80);
        $body = mb_substr((string) ($event['body'] ?? 'New activity'), 0, 240);
        $sessionId = (string) ($event['sessionId'] ?? '');

        $dataMap = [
            'type' => (string) ($event['type'] ?? 'customer_message'),
            'eventId' => (string) $event['id'],
            'sessionId' => $sessionId,
            'customerLabel' => mb_substr((string) ($event['customerLabel'] ?? ''), 0, 64),
            'title' => $title,
            'body' => $body,
            'messageId' => (string) ($event['messageId'] ?? ''),
            'code' => (string) ($event['code'] ?? ''),
            'callType' => (string) ($event['callType'] ?? ''),
            'timestamp' => (string) $event['createdAt'],
            'clickAction' => 'OPEN_ADMIN_CHAT',
        ];

        $retriedOauth = false;
        foreach ($targets as $target) {
            $platform = ($target['platform'] ?? 'android') === 'web' ? 'web' : 'android';
            $deliveryMode = ($target['deliveryMode'] ?? 'hybrid') === 'data_only' ? 'data_only' : 'hybrid';
            $messagePayload = [
                'token' => $target['fcmToken'],
                'data' => $dataMap,
            ];

            if ($platform === 'web') {
                $messagePayload['notification'] = [
                    'title' => $title,
                    'body' => $body,
                ];
                $messagePayload['webpush'] = [
                    'headers' => ['Urgency' => 'high'],
                    'notification' => [
                        'title' => $title,
                        'body' => $body,
                        'icon' => '/api/branding/icon.png',
                        'badge' => '/api/branding/icon.png',
                        'tag' => 'adm_' . $sessionId,
                        'renotify' => true,
                    ],
                    'fcm_options' => ['link' => '/'],
                ];
            } else {
                $messagePayload['android'] = [
                    'priority' => 'HIGH',
                    'ttl' => '2419200s',
                ];
                if ($deliveryMode !== 'data_only') {
                    $messagePayload['notification'] = [
                        'title' => $title,
                        'body' => $body,
                    ];
                    $messagePayload['android']['notification'] = [
                        'channel_id' => 'pingza_admin_alerts',
                        'tag' => 'adm_' . $sessionId,
                        'sound' => 'default',
                        'default_vibrate_timings' => true,
                        'notification_priority' => 'PRIORITY_HIGH',
                        'click_action' => 'OPEN_ADMIN_CHAT',
                    ];
                }
            }

            $res = sendSingleFcmV1Message($sa['project_id'], $accessToken, ['message' => $messagePayload]);
            if (!$res['ok'] && $res['httpCode'] === 401 && !$retriedOauth) {
                $retriedOauth = true;
                $refreshed = getFcmAccessToken($sa, true);
                if (is_string($refreshed) && $refreshed !== '') {
                    $accessToken = $refreshed;
                    $res = sendSingleFcmV1Message($sa['project_id'], $accessToken, ['message' => $messagePayload]);
                }
            }

            $deviceId = (string) ($target['deviceId'] ?? '');
            if ($res['ok']) {
                withFileLock('adm_dev_' . $deviceId, function () use ($deviceId, $target) {
                    $rec = readJsonFile(adminDeviceFilePath($deviceId), null);
                    if (is_array($rec) && ($rec['fcmToken'] ?? '') === $target['fcmToken']) {
                        $rec['lastSuccessAt'] = nowMs();
                        unset($rec['lastError'], $rec['lastErrorAt']);
                        writeJsonFile(adminDeviceFilePath($deviceId), $rec);
                    }
                });
            } elseif (isFcmPermanentTokenError((int) $res['httpCode'], $res['body'])) {
                removeStaleAdminDevice($deviceId, (string) $target['fcmToken']);
            } else {
                $errMsg = (string) ($res['body']['error']['message'] ?? ('HTTP ' . $res['httpCode']));
                withFileLock('adm_dev_' . $deviceId, function () use ($deviceId, $target, $errMsg) {
                    $rec = readJsonFile(adminDeviceFilePath($deviceId), null);
                    if (is_array($rec) && ($rec['fcmToken'] ?? '') === $target['fcmToken']) {
                        $rec['lastError'] = mb_substr($errMsg, 0, 200);
                        $rec['lastErrorAt'] = nowMs();
                        writeJsonFile(adminDeviceFilePath($deviceId), $rec);
                    }
                });
            }
        }
    } catch (\Throwable $e) {
        // Admin alert failures must never block customer endpoints
    }
}

function formatCallSummaryText(string $callType, int $durationSec, string $outcome): string
{
    $label = $callType === 'video' ? 'Video call' : 'Voice call';
    if ($outcome === 'missed') {
        return 'Missed ' . ($callType === 'video' ? 'video' : 'voice') . ' call';
    }
    if ($outcome === 'cancelled' || $durationSec <= 0) {
        return $label . ' · Cancelled';
    }
    $safe = max(1, $durationSec);
    $mins = (int) floor($safe / 60);
    $secs = $safe % 60;
    if ($mins > 0 && $secs > 0) {
        return "{$label} · {$mins} min {$secs} sec";
    }
    if ($mins > 0) {
        return "{$label} · {$mins} min";
    }
    return "{$label} · {$secs} sec";
}

function serveMediaFile(string $mediaId, bool $isHead): void
{
    if (!isValidId($mediaId)) {
        sendJson(400, ['error' => 'Invalid media ID.']);
    }
    $filePath = MEDIA_DIR . '/' . $mediaId;
    if (!is_file($filePath)) {
        sendJson(404, ['error' => 'Media file not found.']);
    }

    if (function_exists('session_status') && session_status() === PHP_SESSION_ACTIVE) {
        @session_write_close();
    }
    @ini_set('zlib.output_compression', 'Off');
    @ini_set('output_buffering', 'Off');
    if (function_exists('apache_setenv')) {
        @apache_setenv('no-gzip', '1');
    }
    while (ob_get_level() > 0) {
        @ob_end_clean();
    }

    $meta = readJsonFile(MEDIA_DIR . '/' . $mediaId . '.meta.json', []);
    $mimeType = is_string($meta['mimeType'] ?? null) && $meta['mimeType'] !== ''
        ? $meta['mimeType']
        : 'application/octet-stream';
    $fileSize = (int) filesize($filePath);

    header('Accept-Ranges: bytes');
    header('Content-Type: ' . $mimeType);
    header('Cache-Control: public, max-age=31536000, immutable');
    header('X-Accel-Buffering: no');
    header('Content-Encoding: identity');

    if ($fileSize === 0) {
        header('Content-Length: 0');
        http_response_code(200);
        exit;
    }

    $rangeHeader = $_SERVER['HTTP_RANGE'] ?? '';
    $start = 0;
    $end = $fileSize - 1;
    $status = 200;

    if (is_string($rangeHeader) && preg_match('/bytes=(\d*)-(\d*)/i', $rangeHeader, $m)) {
        $reqStart = $m[1] !== '' ? (int) $m[1] : null;
        $reqEnd = $m[2] !== '' ? (int) $m[2] : null;

        if ($reqStart === null && $reqEnd !== null) {
            $start = max(0, $fileSize - $reqEnd);
            $end = $fileSize - 1;
        } else {
            $start = $reqStart ?? 0;
            $end = $reqEnd !== null ? min($fileSize - 1, $reqEnd) : ($fileSize - 1);
        }

        if ($start > $end || $start >= $fileSize) {
            header("Content-Range: bytes */{$fileSize}");
            http_response_code(416);
            exit;
        }
        $status = 206;
        header("Content-Range: bytes {$start}-{$end}/{$fileSize}");
    }

    $length = $end - $start + 1;
    header('Content-Length: ' . $length);
    http_response_code($status);

    if ($isHead) {
        exit;
    }

    $fp = @fopen($filePath, 'rb');
    if (!$fp) {
        exit;
    }
    @set_time_limit(0);
    fseek($fp, $start);
    $remaining = $length;
    $chunkSize = 65536;
    while ($remaining > 0 && !feof($fp) && !connection_aborted()) {
        $readLen = min($chunkSize, $remaining);
        $buf = fread($fp, $readLen);
        if ($buf === false || $buf === '') {
            break;
        }
        echo $buf;
        if (ob_get_level() > 0) {
            @ob_flush();
        }
        flush();
        $remaining -= strlen($buf);
    }
    fclose($fp);
    exit;
}

ensureStorageDirs();

$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
$rawUri = $_SERVER['REQUEST_URI'] ?? '/';
$pathOnly = parse_url($rawUri, PHP_URL_PATH) ?: '/';
$apiPos = strpos($pathOnly, '/api');
$route = $apiPos !== false ? substr($pathOnly, $apiPos + 4) : $pathOnly;
$route = '/' . ltrim($route, '/');
if ($route !== '/') {
    $route = rtrim($route, '/');
}

applyCorsHeadersIfAllowed();
if ($method === 'OPTIONS') {
    http_response_code(204);
    exit;
}

// 1. Storage status
if ($method === 'GET' && ($route === '/storage-status' || $route === '/health')) {
    sendJson(200, [
        'ok' => true,
        'backend' => 'hosting',
        'runtime' => 'php',
        'retention' => 'unlimited',
        'autoDelete24h' => false,
    ]);
}

// 2. Branding & Dynamic PWA Manifest / App Icon
if ($method === 'GET' && ($route === '/manifest.webmanifest' || $route === '/branding/manifest.webmanifest')) {
    $branding = readJsonFile(DATA_DIR . '/branding.json', defaultBranding());
    $appName = trim((string) ($branding['appName'] ?? ''));
    $displayName = trim((string) ($branding['displayName'] ?? ''));
    $effectiveName = $appName !== '' ? $appName : ($displayName !== '' ? $displayName : 'Messages');
    $shortName = mb_substr($effectiveName, 0, 12);
    $appIconDataUrl = trim((string) ($branding['appIconDataUrl'] ?? ''));
    $updatedAt = (int) ($branding['updatedAt'] ?? 1);
    $hasCustomPng = strpos($appIconDataUrl, 'data:image/png;base64,') === 0;

    $icons = $hasCustomPng
        ? [
            [
                'src' => '/api/branding/icon.png?s=192&v=' . $updatedAt,
                'sizes' => '192x192',
                'type' => 'image/png',
                'purpose' => 'any',
            ],
            [
                'src' => '/api/branding/icon.png?s=512&v=' . $updatedAt,
                'sizes' => '512x512',
                'type' => 'image/png',
                'purpose' => 'any',
            ],
            [
                'src' => '/api/branding/icon.png?s=maskable&v=' . $updatedAt,
                'sizes' => '512x512',
                'type' => 'image/png',
                'purpose' => 'maskable',
            ],
        ]
        : [
            ['src' => '/pwa-192x192.png', 'sizes' => '192x192', 'type' => 'image/png', 'purpose' => 'any'],
            ['src' => '/pwa-512x512.png', 'sizes' => '512x512', 'type' => 'image/png', 'purpose' => 'any'],
            ['src' => '/pwa-maskable-512x512.png', 'sizes' => '512x512', 'type' => 'image/png', 'purpose' => 'maskable'],
        ];

    http_response_code(200);
    header('Content-Type: application/manifest+json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    echo json_encode([
        'id' => '/',
        'name' => $effectiveName,
        'short_name' => $shortName,
        'description' => 'A modern, mobile-first single-page messaging interface.',
        'start_url' => '/',
        'scope' => '/',
        'display' => 'standalone',
        'display_override' => ['standalone', 'minimal-ui'],
        'orientation' => 'portrait-primary',
        'background_color' => '#0B0D11',
        'theme_color' => '#0B0D11',
        'prefer_related_applications' => false,
        'icons' => $icons,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

if ($method === 'GET' && $route === '/branding/icon.png') {
    $branding = readJsonFile(DATA_DIR . '/branding.json', defaultBranding());
    $appIconDataUrl = trim((string) ($branding['appIconDataUrl'] ?? ''));
    $prefix = 'data:image/png;base64,';
    if (strpos($appIconDataUrl, $prefix) === 0) {
        $raw = base64_decode(substr($appIconDataUrl, strlen($prefix)), true);
        if (is_string($raw) && strlen($raw) > 8) {
            http_response_code(200);
            header('Content-Type: image/png');
            header('Cache-Control: public, max-age=3600');
            header('Content-Length: ' . strlen($raw));
            echo $raw;
            exit;
        }
    }
    $fallbackPath = dirname(__DIR__) . '/pwa-512x512.png';
    if (is_file($fallbackPath)) {
        http_response_code(200);
        header('Content-Type: image/png');
        header('Cache-Control: public, max-age=300');
        readfile($fallbackPath);
        exit;
    }
    http_response_code(404);
    exit;
}

if ($method === 'GET' && ($route === '/settings/branding' || $route === '/admin/settings/branding')) {
    if ($route === '/admin/settings/branding') {
        requireAdmin();
    }
    $branding = readJsonFile(DATA_DIR . '/branding.json', defaultBranding());
    sendJson(200, $branding);
}

if ($method === 'PUT' && $route === '/admin/settings/branding') {
    requireAdmin();
    $body = readJsonBody();
    $saved = [
        'displayName' => mb_substr(trim((string) ($body['displayName'] ?? '')), 0, 64),
        'appName' => mb_substr(trim((string) ($body['appName'] ?? '')), 0, 64),
        'logoDataUrl' => trim((string) ($body['logoDataUrl'] ?? '')),
        'appIconDataUrl' => trim((string) ($body['appIconDataUrl'] ?? '')),
        'updatedAt' => nowMs(),
    ];
    writeJsonFile(DATA_DIR . '/branding.json', $saved);
    sendJson(200, $saved);
}

// 3. Welcome call config
if ($method === 'GET' && ($route === '/settings/welcome-call' || $route === '/admin/settings/welcome-call')) {
    if ($route === '/admin/settings/welcome-call') {
        requireAdmin();
    }
    $cfg = readJsonFile(DATA_DIR . '/welcome_call.json', defaultWelcomeCall());
    $vid = trim((string) ($cfg['videoId'] ?? ''));
    if ($vid !== '' && isValidId($vid)) {
        $cfg['videoUrl'] = '/api/media/' . $vid;
    }
    sendJson(200, $cfg);
}

if ($method === 'PUT' && $route === '/admin/settings/welcome-call') {
    requireAdmin();
    $body = readJsonBody();
    $saved = [
        'enabled' => (bool) ($body['enabled'] ?? true),
        'videoId' => mb_substr(trim((string) ($body['videoId'] ?? '')), 0, 128),
        'videoFileName' => mb_substr(trim((string) ($body['videoFileName'] ?? '')), 0, 200),
        'videoMimeType' => mb_substr(trim((string) ($body['videoMimeType'] ?? 'video/mp4')) ?: 'video/mp4', 0, 100),
        'videoDurationSec' => max(0, min(3600, (int) round((float) ($body['videoDurationSec'] ?? 0)))),
        'callDurationSec' => max(5, min(300, (int) round((float) ($body['callDurationSec'] ?? 30)))),
        'ringDurationSec' => max(1, min(30, (int) round((float) ($body['ringDurationSec'] ?? 5)))),
        'updatedAt' => nowMs(),
    ];
    writeJsonFile(DATA_DIR . '/welcome_call.json', $saved);
    sendJson(200, $saved);
}

function hydrateSequenceAudioUrlsPhp(array $messages): array
{
    $out = [];
    foreach ($messages as $item) {
        if (!is_array($item)) {
            $out[] = $item;
            continue;
        }
        if (($item['type'] ?? '') === 'audio' && is_array($item['audio'] ?? null)) {
            $sid = trim((string) ($item['audio']['storageId'] ?? ''));
            if ($sid !== '' && isValidId($sid)) {
                $item['audio']['url'] = '/api/media/' . $sid;
            }
        }
        $out[] = $item;
    }
    return $out;
}

// 4. Auto-reply sequences
if ($method === 'GET' && preg_match('#^/(?:admin/)?settings/sequences/([a-zA-Z0-9_-]+)$#', $route, $m)) {
    if (strpos($route, '/admin/') === 0) {
        requireAdmin();
    }
    $key = $m[1];
    if (!in_array($key, VALID_SEQUENCES, true)) {
        sendJson(404, ['error' => 'Invalid sequence key.']);
    }
    $seq = readJsonFile(SEQ_DIR . '/' . $key . '.json', defaultSequence());
    $seq['messages'] = hydrateSequenceAudioUrlsPhp(is_array($seq['messages'] ?? null) ? $seq['messages'] : []);
    sendJson(200, $seq);
}

if (preg_match('#^/admin/settings/sequences/([a-zA-Z0-9_-]+)$#', $route, $m) && $method === 'PUT') {
    requireAdmin();
    $key = $m[1];
    if (!in_array($key, VALID_SEQUENCES, true)) {
        sendJson(404, ['error' => 'Invalid sequence key.']);
    }
    $body = readJsonBody();
    $rawMsgs = is_array($body['messages'] ?? null) ? $body['messages'] : [];
    $cleanMsgs = [];
    foreach ($rawMsgs as $item) {
        if (!is_array($item)) {
            continue;
        }
        $id = isValidId((string) ($item['id'] ?? ''))
            ? (string) $item['id']
            : ('item_' . bin2hex(random_bytes(6)));
        $type = ($item['type'] ?? 'text') === 'audio' ? 'audio' : 'text';
        $entry = [
            'id' => $id,
            'type' => $type,
            'text' => mb_substr((string) ($item['text'] ?? ''), 0, 4000),
        ];
        if ($type === 'audio' && is_array($item['audio'] ?? null)) {
            $a = $item['audio'];
            $entry['audio'] = [
                'storageId' => mb_substr(trim((string) ($a['storageId'] ?? '')), 0, 128),
                'fileName' => mb_substr(trim((string) ($a['fileName'] ?? 'audio.mp3')), 0, 200),
                'mimeType' => mb_substr(trim((string) ($a['mimeType'] ?? 'audio/mpeg')), 0, 100),
                'durationSec' => max(0, min(3600, (int) round((float) ($a['durationSec'] ?? 0)))),
            ];
        }
        $cleanMsgs[] = $entry;
    }

    $saved = [
        'enabled' => (bool) ($body['enabled'] ?? true),
        'messages' => $cleanMsgs,
        'updatedAt' => nowMs(),
    ];
    writeJsonFile(SEQ_DIR . '/' . $key . '.json', $saved);
    sendJson(200, $saved);
}

// 4b. Keyword-based auto-replies (triggered after built-in stages finish)
if ($method === 'GET' && ($route === '/settings/keyword-replies' || $route === '/admin/settings/keyword-replies')) {
    if ($route === '/admin/settings/keyword-replies') {
        requireAdmin();
    }
    $cfg = readJsonFile(KEYWORD_REPLIES_FILE, [
        'enabled' => true,
        'rules' => [],
        'updatedAt' => nowMs(),
    ]);
    if (!is_array($cfg)) {
        $cfg = ['enabled' => true, 'rules' => [], 'updatedAt' => nowMs()];
    }
    $rawRules = is_array($cfg['rules'] ?? null) ? array_values($cfg['rules']) : [];
    $rules = [];
    foreach ($rawRules as $rule) {
        if (is_array($rule)) {
            $rule['messages'] = hydrateSequenceAudioUrlsPhp(is_array($rule['messages'] ?? null) ? $rule['messages'] : []);
        }
        $rules[] = $rule;
    }
    sendJson(200, [
        'enabled' => isset($cfg['enabled']) ? (bool) $cfg['enabled'] : true,
        'rules' => $rules,
        'updatedAt' => (int) ($cfg['updatedAt'] ?? nowMs()),
    ]);
}

if ($method === 'PUT' && $route === '/admin/settings/keyword-replies') {
    requireAdmin();
    $body = readJsonBody();
    $rawRules = is_array($body['rules'] ?? null) ? $body['rules'] : [];
    $cleanRules = [];

    foreach ($rawRules as $rawRule) {
        if (!is_array($rawRule) || count($cleanRules) >= 100) {
            continue;
        }
        $ruleIdRaw = trim((string) ($rawRule['id'] ?? ''));
        $ruleId = isValidId($ruleIdRaw)
            ? $ruleIdRaw
            : ('kwrule_' . bin2hex(random_bytes(6)));
        $ruleTitle = mb_substr(trim((string) ($rawRule['title'] ?? '')), 0, 80);
        $ruleEnabled = isset($rawRule['enabled']) ? (bool) $rawRule['enabled'] : true;

        $rawKeywords = is_array($rawRule['keywords'] ?? null) ? $rawRule['keywords'] : [];
        $cleanKeywords = [];
        $seenKw = [];
        foreach ($rawKeywords as $rawKw) {
            if (!is_string($rawKw) && !is_numeric($rawKw)) {
                continue;
            }
            $kw = mb_substr(trim((string) $rawKw), 0, 120);
            if ($kw === '') {
                continue;
            }
            $kwKey = function_exists('mb_strtolower') ? mb_strtolower($kw, 'UTF-8') : strtolower($kw);
            if (isset($seenKw[$kwKey])) {
                continue;
            }
            $seenKw[$kwKey] = true;
            $cleanKeywords[] = $kw;
            if (count($cleanKeywords) >= 50) {
                break;
            }
        }

        $rawMsgs = is_array($rawRule['messages'] ?? null) ? $rawRule['messages'] : [];
        $cleanMsgs = [];
        foreach ($rawMsgs as $item) {
            if (!is_array($item) || count($cleanMsgs) >= 20) {
                continue;
            }
            $itemIdRaw = trim((string) ($item['id'] ?? ''));
            $itemId = isValidId($itemIdRaw)
                ? $itemIdRaw
                : ('kwm_' . bin2hex(random_bytes(6)));
            $type = ($item['type'] ?? 'text') === 'audio' ? 'audio' : 'text';
            $entry = [
                'id' => $itemId,
                'type' => $type,
                'text' => mb_substr((string) ($item['text'] ?? ''), 0, 4000),
            ];
            if ($type === 'audio' && is_array($item['audio'] ?? null)) {
                $a = $item['audio'];
                $storageId = mb_substr(trim((string) ($a['storageId'] ?? '')), 0, 128);
                if ($storageId !== '' && isValidId($storageId)) {
                    $entry['audio'] = [
                        'storageId' => $storageId,
                        'fileName' => mb_substr(trim((string) ($a['fileName'] ?? 'audio.mp3')), 0, 200),
                        'mimeType' => mb_substr(trim((string) ($a['mimeType'] ?? 'audio/mpeg')), 0, 100),
                        'durationSec' => max(0, min(3600, (int) round((float) ($a['durationSec'] ?? 0)))),
                    ];
                }
            }
            $cleanMsgs[] = $entry;
        }

        $cleanRules[] = [
            'id' => $ruleId,
            'enabled' => $ruleEnabled,
            'title' => $ruleTitle,
            'keywords' => $cleanKeywords,
            'messages' => $cleanMsgs,
            'updatedAt' => nowMs(),
        ];
    }

    $saved = [
        'enabled' => isset($body['enabled']) ? (bool) $body['enabled'] : true,
        'rules' => $cleanRules,
        'updatedAt' => nowMs(),
    ];
    withFileLock('keyword_replies', function () use ($saved) {
        writeJsonFile(KEYWORD_REPLIES_FILE, $saved);
    });
    sendJson(200, $saved);
}

// 5. PWA install analytics
if ($method === 'POST' && $route === '/pwa-installs') {
    $body = readJsonBody();
    $installId = trim((string) ($body['installId'] ?? ''));
    if (!isValidSessionId($installId)) {
        sendJson(400, ['error' => 'Invalid installId.']);
    }
    $platform = in_array($body['platform'] ?? '', ['android-chrome', 'ios-safari', 'ios-other', 'other'], true)
        ? (string) $body['platform']
        : 'other';
    $source = ($body['source'] ?? '') === 'standalone-launch' ? 'standalone-launch' : 'appinstalled';

    $result = withFileLock('pwa_installs', function () use ($installId, $platform, $source) {
        $file = DATA_DIR . '/pwa_installs.json';
        $all = readJsonFile($file, []);
        $now = nowMs();
        $existing = $all[$installId] ?? null;
        if (is_array($existing)) {
            if ($source === 'standalone-launch' && ($existing['source'] ?? '') !== 'standalone-launch') {
                $existing['source'] = 'standalone-launch';
                $existing['platform'] = $platform;
                $existing['updatedAt'] = $now;
                $all[$installId] = $existing;
                writeJsonFile($file, $all);
            }
            return $all[$installId];
        }
        $record = [
            'installId' => $installId,
            'platform' => $platform,
            'source' => $source,
            'createdAt' => $now,
            'updatedAt' => $now,
        ];
        $all[$installId] = $record;
        writeJsonFile($file, $all);
        return $record;
    });

    sendJson(200, ['ok' => true, 'record' => $result]);
}

if ($method === 'GET' && $route === '/admin/pwa-installs') {
    requireAdmin();
    $all = readJsonFile(DATA_DIR . '/pwa_installs.json', []);
    $items = array_values(array_filter($all, 'is_array'));
    usort($items, static fn($a, $b) => ((int) ($b['updatedAt'] ?? 0)) <=> ((int) ($a['updatedAt'] ?? 0)));
    sendJson(200, ['installs' => $items]);
}

// 6. Video gallery
if ($method === 'GET' && $route === '/admin/video-gallery') {
    requireAdmin();
    $all = readJsonFile(DATA_DIR . '/video_gallery.json', []);
    $items = [];
    foreach ($all as $item) {
        if (!is_array($item)) {
            continue;
        }
        $vid = trim((string) ($item['videoId'] ?? ''));
        if ($vid !== '' && isValidId($vid)) {
            $item['videoUrl'] = '/api/media/' . $vid;
        }
        $items[] = $item;
    }
    usort($items, static fn($a, $b) => ((int) ($b['updatedAt'] ?? 0)) <=> ((int) ($a['updatedAt'] ?? 0)));
    sendJson(200, ['items' => $items]);
}

if ($method === 'POST' && $route === '/admin/video-gallery') {
    requireAdmin();
    $body = readJsonBody();
    $videoId = trim((string) ($body['videoId'] ?? ''));
    if (!isValidId($videoId)) {
        sendJson(400, ['error' => 'Invalid videoId.']);
    }
    $fileName = mb_substr(trim((string) ($body['fileName'] ?? 'video.mp4')) ?: 'video.mp4', 0, 200);
    $rawTitle = trim((string) ($body['title'] ?? ''));
    if ($rawTitle === '') {
        $rawTitle = preg_replace('/\.[^.]+$/', '', $fileName) ?: 'Saved Video';
    }
    $title = mb_substr($rawTitle, 0, 120);
    $mimeType = mb_substr(trim((string) ($body['mimeType'] ?? 'video/mp4')) ?: 'video/mp4', 0, 100);
    $durationSec = max(0, min(3600, (int) round((float) ($body['durationSec'] ?? 0))));
    $sizeBytes = max(0, (int) round((float) ($body['sizeBytes'] ?? 0)));
    $thumbnailDataUrl = is_string($body['thumbnailDataUrl'] ?? null) ? $body['thumbnailDataUrl'] : '';

    $savedItem = withFileLock('video_gallery', function () use (
        $videoId,
        $title,
        $fileName,
        $mimeType,
        $durationSec,
        $sizeBytes,
        $thumbnailDataUrl
    ) {
        $file = DATA_DIR . '/video_gallery.json';
        $all = readJsonFile($file, []);
        $now = nowMs();
        $prev = is_array($all[$videoId] ?? null) ? $all[$videoId] : null;
        $item = [
            'videoId' => $videoId,
            'title' => $title,
            'fileName' => $fileName,
            'mimeType' => $mimeType,
            'durationSec' => $durationSec,
            'sizeBytes' => $sizeBytes,
            'createdAt' => (int) ($prev['createdAt'] ?? $now),
            'updatedAt' => $now,
        ];
        if ($thumbnailDataUrl !== '') {
            $item['thumbnailDataUrl'] = $thumbnailDataUrl;
        } elseif (!empty($prev['thumbnailDataUrl'])) {
            $item['thumbnailDataUrl'] = $prev['thumbnailDataUrl'];
        }
        $all[$videoId] = $item;
        writeJsonFile($file, $all);
        return $item;
    });

    sendJson(200, ['item' => $savedItem]);
}

if (preg_match('#^/admin/video-gallery/([a-zA-Z0-9_-]+)$#', $route, $m)) {
    $videoId = $m[1];
    if (!isValidId($videoId)) {
        sendJson(400, ['error' => 'Invalid videoId.']);
    }

    if ($method === 'PATCH') {
        requireAdmin();
        $body = readJsonBody();
        $title = mb_substr(trim((string) ($body['title'] ?? '')), 0, 120);
        if ($title === '') {
            sendJson(400, ['error' => 'Title is required.']);
        }
        withFileLock('video_gallery', function () use ($videoId, $title) {
            $file = DATA_DIR . '/video_gallery.json';
            $all = readJsonFile($file, []);
            if (is_array($all[$videoId] ?? null)) {
                $all[$videoId]['title'] = $title;
                $all[$videoId]['updatedAt'] = nowMs();
                writeJsonFile($file, $all);
            }
        });
        sendJson(200, ['ok' => true]);
    }

    if ($method === 'DELETE') {
        requireAdmin();
        withFileLock('video_gallery', function () use ($videoId) {
            $file = DATA_DIR . '/video_gallery.json';
            $all = readJsonFile($file, []);
            unset($all[$videoId]);
            writeJsonFile($file, $all);
        });
        deleteMediaFiles($videoId);
        sendJson(200, ['ok' => true]);
    }
}

// 7. Chunked binary media upload & HTTP Range streaming
if ($method === 'POST' && $route === '/media/upload-chunk') {
    $mediaId = trim((string) ($_GET['id'] ?? $_SERVER['HTTP_X_MEDIA_ID'] ?? ''));
    $index = (int) ($_GET['index'] ?? $_SERVER['HTTP_X_CHUNK_INDEX'] ?? 0);
    $totalChunks = (int) ($_GET['totalChunks'] ?? $_SERVER['HTTP_X_TOTAL_CHUNKS'] ?? 1);
    $mimeType = mb_substr(trim((string) ($_GET['mimeType'] ?? $_SERVER['HTTP_X_MIME_TYPE'] ?? 'application/octet-stream')), 0, 100);
    $fileName = mb_substr(trim((string) ($_GET['fileName'] ?? $_SERVER['HTTP_X_FILE_NAME'] ?? '')), 0, 200);

    if (!isValidId($mediaId) || strlen($mediaId) < 4) {
        sendJson(400, ['error' => 'Invalid media ID.']);
    }
    $isCustomerVoice = (bool) preg_match('/^voice_[a-zA-Z0-9_-]{6,120}$/', $mediaId);
    if (!$isCustomerVoice) {
        requireAdmin();
    }
    if ($totalChunks < 1 || $totalChunks > 220 || $index < 0 || $index >= $totalChunks) {
        sendJson(400, ['error' => 'Invalid chunk parameters.']);
    }

    $rawChunk = file_get_contents('php://input');
    if ($rawChunk === false) {
        sendJson(400, ['error' => 'Failed to read upload chunk.']);
    }
    if (strlen($rawChunk) > 2 * 1024 * 1024) {
        sendJson(413, ['error' => 'Chunk exceeds 2 MB limit.']);
    }
    if (str_starts_with($mediaId, 'apk_') && $index === 0) {
        if (strlen($rawChunk) < 4 || substr($rawChunk, 0, 4) !== "\x50\x4b\x03\x04") {
            sendJson(400, ['error' => 'Invalid APK file signature. Please upload a valid .apk file.']);
        }
    }

    $partPath = MEDIA_DIR . '/' . $mediaId . '.part';
    $finalPath = MEDIA_DIR . '/' . $mediaId;

    $mode = $index === 0 ? 'wb' : 'ab';
    $fp = @fopen($partPath, $mode);
    if (!$fp) {
        sendJson(500, ['error' => 'Could not write media file on hosting server.']);
    }
    @flock($fp, LOCK_EX);
    fwrite($fp, $rawChunk);
    fflush($fp);
    @flock($fp, LOCK_UN);
    fclose($fp);

    if ($index === $totalChunks - 1) {
        if (!@rename($partPath, $finalPath)) {
            @copy($partPath, $finalPath);
            @unlink($partPath);
        }
        $sizeBytes = is_file($finalPath) ? (int) filesize($finalPath) : 0;
        writeJsonFile(MEDIA_DIR . '/' . $mediaId . '.meta.json', [
            'id' => $mediaId,
            'mimeType' => $mimeType ?: 'application/octet-stream',
            'fileName' => $fileName,
            'sizeBytes' => $sizeBytes,
            'createdAt' => nowMs(),
        ]);
        sendJson(200, [
            'ok' => true,
            'completed' => true,
            'id' => $mediaId,
            'url' => '/api/media/' . $mediaId,
            'sizeBytes' => $sizeBytes,
        ]);
    }

    sendJson(200, [
        'ok' => true,
        'completed' => false,
        'index' => $index,
    ]);
}

if (preg_match('#^/media/([a-zA-Z0-9_-]+)$#', $route, $m)) {
    $mediaId = $m[1];
    if ($method === 'GET') {
        serveMediaFile($mediaId, false);
    }
    if ($method === 'HEAD') {
        serveMediaFile($mediaId, true);
    }
}

if (preg_match('#^/admin/media/([a-zA-Z0-9_-]+)$#', $route, $m) && $method === 'DELETE') {
    requireAdmin();
    deleteMediaFiles($m[1]);
    sendJson(200, ['ok' => true]);
}

// 8. Customer conversation & messages (Unlimited retention — NO 24h auto-delete)
if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)$#', $route, $m) && $method === 'GET') {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $conv = loadConversation($sessionId);
    if (!$conv) {
        sendJson(200, ['conversation' => null, 'messages' => []]);
    }
    sendJson(200, [
        'conversation' => $conv['summary'],
        'messages' => $conv['messages'],
    ]);
}

if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)/messages$#', $route, $m) && $method === 'POST') {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $sender = ($body['sender'] ?? 'customer') === 'welcome' ? 'welcome' : 'customer';
    $msgId = isValidId((string) ($body['id'] ?? ''))
        ? (string) $body['id']
        : (($sender === 'welcome' ? 'wel_' : 'msg_') . bin2hex(random_bytes(8)));
    $text = mb_substr((string) ($body['text'] ?? ''), 0, 4000);
    $timestamp = isset($body['timestamp']) && is_numeric($body['timestamp'])
        ? (int) $body['timestamp']
        : nowMs();

    $msg = [
        'id' => $msgId,
        'text' => $text,
        'sender' => $sender === 'welcome' ? 'remote' : 'customer',
        'rawSender' => $sender,
        'timestamp' => $timestamp,
        'status' => 'sent',
    ];

    if (is_array($body['audio'] ?? null)) {
        $a = $body['audio'];
        $storageId = mb_substr(trim((string) ($a['storageId'] ?? '')), 0, 128);
        if ($storageId !== '' && isValidId($storageId)) {
            $msg['audio'] = [
                'storageId' => $storageId,
                'mimeType' => mb_substr(trim((string) ($a['mimeType'] ?? 'audio/mpeg')), 0, 100),
                'durationSec' => max(0, min(3600, (int) round((float) ($a['durationSec'] ?? 1)))),
                'url' => '/api/media/' . $storageId,
            ];
        }
    }

    if (is_array($body['attachments'] ?? null) && !empty($body['attachments'])) {
        $att = $body['attachments'][0];
        if (is_array($att)) {
            $kind = ($att['kind'] ?? '') === 'image' ? 'image' : 'file';
            $msg['attachments'] = [[
                'id' => $msgId . '_att',
                'kind' => $kind,
                'name' => mb_substr(trim((string) ($att['name'] ?? 'Attachment')), 0, 200),
                'mimeType' => mb_substr(trim((string) ($att['mimeType'] ?? 'application/octet-stream')), 0, 100),
                'size' => max(0, (int) ($att['size'] ?? 0)),
                'url' => $kind === 'image' ? (string) ($att['url'] ?? '') : '',
            ]];
        }
    }

    if (($body['messageKind'] ?? '') === 'codePrompt') {
        $msg['messageKind'] = 'codePrompt';
    }

    $stageField = is_string($body['stageField'] ?? null) ? $body['stageField'] : '';
    $allowedStageFields = [
        'welcomeSent',
        'secondReplySent',
        'thirdReplySent',
        'fourthReplySent',
        'codePromptSent',
        'postCodeReplySent',
    ];

    $previewText = trim($text);
    if ($previewText === '' && !empty($msg['audio'])) {
        $dur = max(1, (int) ($msg['audio']['durationSec'] ?? 1));
        $previewText = $sender === 'welcome' ? "Voice message ({$dur}s)" : "Voice recording ({$dur}s)";
    } elseif ($previewText === '' && !empty($msg['attachments'])) {
        $previewText = (string) ($msg['attachments'][0]['name'] ?? 'Attachment');
    }

    $updatedConv = withFileLock('conv_' . $sessionId, function () use (
        $sessionId,
        $msg,
        $sender,
        $previewText,
        $stageField,
        $allowedStageFields,
        $body
    ) {
        $conv = loadConversation($sessionId) ?? createInitialConversation($sessionId);
        if (!empty($conv['summary']['blocked'])) {
            return [
                'errorStatus' => 403,
                'error' => 'You have been blocked from sending messages.',
                'blocked' => true,
            ];
        }
        foreach ($conv['messages'] as $existingMsg) {
            if (($existingMsg['id'] ?? '') === $msg['id']) {
                if ($stageField !== '' && in_array($stageField, $allowedStageFields, true)) {
                    $conv['summary'][$stageField] = true;
                    $conv['summary']['updatedAt'] = nowMs();
                    writeJsonFile(convFilePath($sessionId), $conv);
                }
                return ['conversation' => $conv['summary'], 'message' => $existingMsg];
            }
        }

        $conv['messages'][] = $msg;
        $conv['summary']['lastMessageText'] = mb_substr($previewText, 0, 500);
        $conv['summary']['lastSender'] = $sender;
        $conv['summary']['messageCount'] = count($conv['messages']);
        if ($sender === 'customer') {
            $conv['summary']['unreadByAdmin'] = ((int) ($conv['summary']['unreadByAdmin'] ?? 0)) + 1;
        }
        if ($stageField !== '' && in_array($stageField, $allowedStageFields, true)) {
            $conv['summary'][$stageField] = true;
        }
        if (!empty($body['welcomeCallUsed'])) {
            $conv['summary']['welcomeCallUsed'] = true;
        }
        $conv['summary']['updatedAt'] = nowMs();
        writeJsonFile(convFilePath($sessionId), $conv);
        return ['conversation' => $conv['summary'], 'message' => $msg, 'isNew' => true];
    });

    if (!empty($updatedConv['errorStatus'])) {
        sendJson((int) $updatedConv['errorStatus'], [
            'error' => (string) $updatedConv['error'],
            'blocked' => !empty($updatedConv['blocked']),
        ]);
    }

    if ($sender === 'customer' && !empty($updatedConv['isNew']) && is_array($updatedConv['conversation'] ?? null)) {
        $convSum = $updatedConv['conversation'];
        $label = (string) ($convSum['customerLabel'] ?? ('Customer ' . strtoupper(substr($sessionId, -4))));
        recordAndNotifyCustomerEvent([
            'type' => 'customer_message',
            'sessionId' => $sessionId,
            'customerLabel' => $label,
            'title' => 'New message from ' . $label,
            'body' => $previewText !== '' ? $previewText : 'New message received',
            'messageId' => $msg['id'],
        ]);
    }

    sendJson(200, [
        'ok' => true,
        'conversation' => $updatedConv['conversation'],
        'message' => $updatedConv['message'],
    ]);
}

if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)/messages/([a-zA-Z0-9_-]+)/status$#', $route, $m) && $method === 'PATCH') {
    $sessionId = $m[1];
    $messageId = $m[2];
    if (!isValidSessionId($sessionId) || !isValidId($messageId)) {
        sendJson(400, ['error' => 'Invalid identifier.']);
    }
    $body = readJsonBody();
    $status = in_array($body['status'] ?? '', ['sent', 'delivered', 'seen'], true)
        ? (string) $body['status']
        : 'sent';

    withFileLock('conv_' . $sessionId, function () use ($sessionId, $messageId, $status) {
        $conv = loadConversation($sessionId);
        if (!$conv) {
            return;
        }
        $changed = false;
        foreach ($conv['messages'] as &$msg) {
            if (($msg['id'] ?? '') === $messageId) {
                $msg['status'] = $status;
                $changed = true;
                break;
            }
        }
        if ($changed) {
            writeJsonFile(convFilePath($sessionId), $conv);
        }
    });

    sendJson(200, ['ok' => true]);
}

if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)/calls$#', $route, $m) && $method === 'POST') {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $callType = ($body['callType'] ?? 'audio') === 'video' ? 'video' : 'audio';
    $durationSec = max(0, min(14400, (int) round((float) ($body['durationSec'] ?? 0))));
    $outcome = in_array($body['outcome'] ?? '', ['completed', 'missed', 'cancelled'], true)
        ? (string) $body['outcome']
        : 'cancelled';
    $summaryText = formatCallSummaryText($callType, $durationSec, $outcome);
    $msgId = 'call_' . bin2hex(random_bytes(8));

    $updated = withFileLock('conv_' . $sessionId, function () use ($sessionId, $callType, $durationSec, $outcome, $summaryText, $msgId) {
        $conv = loadConversation($sessionId) ?? createInitialConversation($sessionId);
        if (!empty($conv['summary']['blocked'])) {
            clearActiveCallFields($conv['summary']);
            writeJsonFile(convFilePath($sessionId), $conv);
            return [
                'errorStatus' => 403,
                'error' => 'You have been blocked from making calls.',
                'blocked' => true,
            ];
        }
        $now = nowMs();
        $conv['messages'][] = [
            'id' => $msgId,
            'text' => mb_substr($summaryText, 0, 500),
            'sender' => 'customer',
            'timestamp' => $now,
            'status' => 'sent',
            'messageKind' => 'callLog',
            'callType' => $callType,
            'callDurationSec' => $durationSec,
            'callOutcome' => $outcome,
        ];
        clearActiveCallFields($conv['summary']);
        $conv['summary']['lastMessageText'] = mb_substr($summaryText, 0, 500);
        $conv['summary']['lastSender'] = 'customer';
        $conv['summary']['messageCount'] = count($conv['messages']);
        $conv['summary']['unreadByAdmin'] = ((int) ($conv['summary']['unreadByAdmin'] ?? 0)) + 1;
        $conv['summary']['lastCallType'] = $callType;
        $conv['summary']['lastCallDurationSec'] = $durationSec;
        $conv['summary']['lastCallOutcome'] = $outcome;
        $conv['summary']['lastCallAt'] = $now;
        $conv['summary']['updatedAt'] = $now;
        writeJsonFile(convFilePath($sessionId), $conv);
        return ['conversation' => $conv['summary']];
    });

    if (!empty($updated['errorStatus'])) {
        sendJson((int) $updated['errorStatus'], [
            'error' => (string) $updated['error'],
            'blocked' => !empty($updated['blocked']),
        ]);
    }

    sendJson(200, ['ok' => true, 'conversation' => $updated['conversation']]);
}

if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)/call-status$#', $route, $m) && $method === 'POST') {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $active = !empty($body['active']);
    $callType = ($body['callType'] ?? 'video') === 'audio' ? 'audio' : 'video';
    $phase = in_array($body['phase'] ?? '', ['ringing', 'connecting', 'connected'], true)
        ? (string) $body['phase']
        : 'ringing';

    $updated = withFileLock('conv_' . $sessionId, function () use ($sessionId, $active, $callType, $phase) {
        $existing = loadConversation($sessionId);
        if (!$active && !$existing) {
            return ['conversation' => null];
        }
        $conv = $existing ?? createInitialConversation($sessionId);
        $now = nowMs();

        if ($active) {
            if (!empty($conv['summary']['blocked'])) {
                clearActiveCallFields($conv['summary']);
                writeJsonFile(convFilePath($sessionId), $conv);
                return [
                    'errorStatus' => 403,
                    'error' => 'You have been blocked from making calls.',
                    'blocked' => true,
                ];
            }

            $wasAlreadyActive = !empty($conv['summary']['activeCallType']);
            $transitionedToConnected = $phase === 'connected' && ($conv['summary']['activeCallPhase'] ?? '') !== 'connected';
            $callTypeChanged = $wasAlreadyActive && ($conv['summary']['activeCallType'] ?? '') !== $callType;

            if (
                !$wasAlreadyActive ||
                $callTypeChanged ||
                $transitionedToConnected ||
                !isset($conv['summary']['activeCallStartedAt'])
            ) {
                $conv['summary']['activeCallStartedAt'] = $now;
            }

            $conv['summary']['activeCallType'] = $callType;
            $conv['summary']['activeCallPhase'] = $phase;
            $conv['summary']['activeCallUpdatedAt'] = $now;
            if (!$wasAlreadyActive) {
                $conv['summary']['updatedAt'] = $now;
            }
            writeJsonFile(convFilePath($sessionId), $conv);
        } else {
            $hadActive = !empty($conv['summary']['activeCallType']);
            clearActiveCallFields($conv['summary']);
            if ($hadActive) {
                writeJsonFile(convFilePath($sessionId), $conv);
            }
        }

        return ['conversation' => $conv['summary'], 'newlyStartedCall' => ($active && !$wasAlreadyActive)];
    });

    if (!empty($updated['errorStatus'])) {
        sendJson((int) $updated['errorStatus'], [
            'error' => (string) $updated['error'],
            'blocked' => !empty($updated['blocked']),
        ]);
    }

    if ($active && !empty($updated['newlyStartedCall']) && is_array($updated['conversation'] ?? null)) {
        $convSum = $updated['conversation'];
        $label = (string) ($convSum['customerLabel'] ?? ('Customer ' . strtoupper(substr($sessionId, -4))));
        recordAndNotifyCustomerEvent([
            'type' => 'incoming_call',
            'sessionId' => $sessionId,
            'customerLabel' => $label,
            'title' => $callType === 'video' ? 'Incoming video call' : 'Incoming audio call',
            'body' => $label . ' is calling you now',
            'callType' => $callType,
        ]);
    }

    sendJson(200, ['ok' => true, 'conversation' => $updated['conversation']]);
}

if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)/code$#', $route, $m) && $method === 'POST') {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $code = mb_substr(trim((string) ($body['code'] ?? '')), 0, 64);
    if ($code === '') {
        sendJson(400, ['error' => 'Please enter a valid code number.']);
    }

    $updated = withFileLock('conv_' . $sessionId, function () use ($sessionId, $code) {
        $conv = loadConversation($sessionId) ?? createInitialConversation($sessionId);
        if (!empty($conv['summary']['blocked'])) {
            return [
                'errorStatus' => 403,
                'error' => 'You have been blocked from sending messages.',
                'blocked' => true,
            ];
        }
        $now = nowMs();
        $conv['summary']['submittedCode'] = $code;
        $conv['summary']['codeStatus'] = 'pending';
        $conv['summary']['codeSubmittedAt'] = $now;
        $conv['summary']['lastMessageText'] = mb_substr("Code applied: {$code}", 0, 500);
        $conv['summary']['lastSender'] = 'customer';
        $conv['summary']['unreadByAdmin'] = ((int) ($conv['summary']['unreadByAdmin'] ?? 0)) + 1;
        $conv['summary']['updatedAt'] = $now;
        writeJsonFile(convFilePath($sessionId), $conv);
        return ['conversation' => $conv['summary']];
    });

    if (!empty($updated['errorStatus'])) {
        sendJson((int) $updated['errorStatus'], [
            'error' => (string) $updated['error'],
            'blocked' => !empty($updated['blocked']),
        ]);
    }

    if (is_array($updated['conversation'] ?? null)) {
        $convSum = $updated['conversation'];
        $label = (string) ($convSum['customerLabel'] ?? ('Customer ' . strtoupper(substr($sessionId, -4))));
        recordAndNotifyCustomerEvent([
            'type' => 'code_submitted',
            'sessionId' => $sessionId,
            'customerLabel' => $label,
            'title' => 'Verification code from ' . $label,
            'body' => 'Code applied: ' . $code,
            'code' => $code,
        ]);
    }

    sendJson(200, ['ok' => true, 'conversation' => $updated['conversation']]);
}

if (preg_match('#^/conversations/([a-zA-Z0-9_-]+)/stage$#', $route, $m) && $method === 'POST') {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $allowedFields = [
        'welcomeSent',
        'secondReplySent',
        'thirdReplySent',
        'fourthReplySent',
        'welcomeCallUsed',
        'codePromptSent',
        'postCodeReplySent',
        'customCallUsed',
    ];

    $updated = withFileLock('conv_' . $sessionId, function () use ($sessionId, $body, $allowedFields) {
        $conv = loadConversation($sessionId) ?? createInitialConversation($sessionId);
        $changed = false;
        foreach ($allowedFields as $field) {
            if (!empty($body[$field])) {
                $conv['summary'][$field] = true;
                $changed = true;
            }
        }
        if ($changed || !is_file(convFilePath($sessionId))) {
            $conv['summary']['updatedAt'] = nowMs();
            writeJsonFile(convFilePath($sessionId), $conv);
        }
        return $conv['summary'];
    });

    sendJson(200, ['ok' => true, 'conversation' => $updated]);
}

// 9. Admin conversations & replies
if ($method === 'GET' && $route === '/admin/conversations') {
    requireAdmin();
    $now = nowMs();
    $files = glob(CONV_DIR . '/*.json') ?: [];
    $list = [];
    foreach ($files as $file) {
        $data = readJsonFile($file, null);
        if (is_array($data) && is_array($data['summary'] ?? null)) {
            $list[] = sanitizeSummaryForRead($data['summary'], $now);
        }
    }
    usort($list, static fn($a, $b) => ((int) ($b['updatedAt'] ?? 0)) <=> ((int) ($a['updatedAt'] ?? 0)));
    sendJson(200, ['conversations' => $list, 'serverNow' => $now]);
}

if (preg_match('#^/admin/conversations/([a-zA-Z0-9_-]+)$#', $route, $m)) {
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }

    if ($method === 'GET') {
        requireAdmin();
        $now = nowMs();
        $conv = loadConversation($sessionId);
        if (!$conv) {
            sendJson(200, ['conversation' => null, 'messages' => [], 'serverNow' => $now]);
        }
        sendJson(200, [
            'conversation' => sanitizeSummaryForRead($conv['summary'], $now),
            'messages' => $conv['messages'],
            'serverNow' => $now,
        ]);
    }

    if ($method === 'DELETE') {
        requireAdmin();
        withFileLock('conv_' . $sessionId, function () use ($sessionId) {
            $conv = loadConversation($sessionId);
            if ($conv && is_array($conv['messages'] ?? null)) {
                foreach ($conv['messages'] as $msg) {
                    $audioId = $msg['audio']['storageId'] ?? '';
                    if (is_string($audioId) && str_starts_with($audioId, 'voice_')) {
                        deleteMediaFiles($audioId);
                    }
                }
            }
            $file = convFilePath($sessionId);
            if (is_file($file)) {
                @unlink($file);
            }
        });
        // Clean stale message-level dispatch log without sending any notification
        $sentPath = fcmSentFilePath($sessionId);
        if (is_file($sentPath)) {
            @unlink($sentPath);
        }
        sendJson(200, ['ok' => true]);
    }
}

if (preg_match('#^/admin/conversations/([a-zA-Z0-9_-]+)/reply$#', $route, $m) && $method === 'POST') {
    requireAdmin();
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $text = mb_substr(trim((string) ($body['text'] ?? '')), 0, 4000);
    $audioInput = is_array($body['audio'] ?? null) ? $body['audio'] : null;
    $clientReplyIdRaw = trim((string) ($body['clientReplyId'] ?? ''));
    $clientReplyId = ($clientReplyIdRaw !== '' && isValidId($clientReplyIdRaw)) ? $clientReplyIdRaw : '';

    if ($text === '' && !$audioInput) {
        sendJson(400, ['error' => 'Reply text or audio is required.']);
    }

    $msgId = $clientReplyId !== ''
        ? $clientReplyId
        : (($audioInput ? 'admaud_' : 'adm_') . bin2hex(random_bytes(8)));
    $now = nowMs();
    $msg = [
        'id' => $msgId,
        'text' => $audioInput ? '' : $text,
        'sender' => 'remote',
        'timestamp' => $now,
        'status' => 'sent',
    ];

    if ($audioInput) {
        $storageId = mb_substr(trim((string) ($audioInput['storageId'] ?? '')), 0, 128);
        if (!isValidId($storageId)) {
            sendJson(400, ['error' => 'Invalid audio storageId.']);
        }
        $dur = max(1, min(3600, (int) round((float) ($audioInput['durationSec'] ?? 1))));
        $msg['audio'] = [
            'storageId' => $storageId,
            'mimeType' => mb_substr(trim((string) ($audioInput['mimeType'] ?? 'audio/mpeg')), 0, 100),
            'durationSec' => $dur,
            'url' => '/api/media/' . $storageId,
        ];
        $preview = "Voice message ({$dur}s)";
    } else {
        $preview = mb_substr($text, 0, 500);
    }

    $saveResult = withFileLock('conv_' . $sessionId, function () use ($sessionId, $msg, $preview, $now) {
        $conv = loadConversation($sessionId) ?? createInitialConversation($sessionId);
        foreach ($conv['messages'] as $existingMsg) {
            if (($existingMsg['id'] ?? '') === $msg['id']) {
                return ['conversation' => $conv['summary'], 'message' => $existingMsg, 'isNew' => false];
            }
        }
        $conv['messages'][] = $msg;
        $conv['summary']['lastMessageText'] = $preview;
        $conv['summary']['lastSender'] = 'remote';
        $conv['summary']['messageCount'] = count($conv['messages']);
        $conv['summary']['unreadByAdmin'] = 0;
        $conv['summary']['updatedAt'] = $now;
        writeJsonFile(convFilePath($sessionId), $conv);
        return ['conversation' => $conv['summary'], 'message' => $msg, 'isNew' => true];
    });

    // Dispatch FCM push only AFTER reply is safely saved to Hosting Storage; failure never fails reply
    if (!empty($saveResult['isNew'])) {
        dispatchAdminReplyPushNotifications($sessionId, $saveResult['conversation'], $saveResult['message'], $preview);
    }

    sendJson(200, [
        'ok' => true,
        'conversation' => $saveResult['conversation'],
        'message' => $saveResult['message'],
    ]);
}

if (preg_match('#^/admin/conversations/([a-zA-Z0-9_-]+)/read$#', $route, $m) && $method === 'POST') {
    requireAdmin();
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    withFileLock('conv_' . $sessionId, function () use ($sessionId) {
        $conv = loadConversation($sessionId);
        if ($conv && ((int) ($conv['summary']['unreadByAdmin'] ?? 0)) !== 0) {
            $conv['summary']['unreadByAdmin'] = 0;
            writeJsonFile(convFilePath($sessionId), $conv);
        }
    });
    sendJson(200, ['ok' => true]);
}

if (preg_match('#^/admin/conversations/([a-zA-Z0-9_-]+)/block$#', $route, $m) && $method === 'POST') {
    requireAdmin();
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $blocked = !empty($body['blocked']);

    $updated = withFileLock('conv_' . $sessionId, function () use ($sessionId, $blocked) {
        $conv = loadConversation($sessionId) ?? createInitialConversation($sessionId);
        $now = nowMs();
        $conv['summary']['blocked'] = $blocked;
        if ($blocked) {
            $conv['summary']['blockedAt'] = $now;
            $conv['summary']['unreadByAdmin'] = 0;
            clearActiveCallFields($conv['summary']);
        } else {
            unset($conv['summary']['blockedAt']);
        }
        $conv['summary']['updatedAt'] = $now;
        writeJsonFile(convFilePath($sessionId), $conv);
        return $conv['summary'];
    });

    sendJson(200, ['ok' => true, 'conversation' => $updated]);
}

if (preg_match('#^/admin/conversations/([a-zA-Z0-9_-]+)/custom-call$#', $route, $m) && $method === 'POST') {
    requireAdmin();
    $sessionId = $m[1];
    if (!isValidSessionId($sessionId)) {
        sendJson(400, ['error' => 'Invalid session ID.']);
    }
    $body = readJsonBody();
    $action = (string) ($body['action'] ?? '');
    if (!in_array($action, ['approve', 'reject', 'revoke'], true)) {
        sendJson(400, ['error' => 'Invalid custom-call action.']);
    }

    $updated = withFileLock('conv_' . $sessionId, function () use ($sessionId, $action, $body) {
        $conv = loadConversation($sessionId);
        if (!$conv) {
            sendJson(404, ['error' => 'Conversation not found.']);
        }
        $now = nowMs();
        if ($action === 'approve') {
            $videoId = trim((string) ($body['videoId'] ?? ''));
            if (!isValidId($videoId) || !is_file(MEDIA_DIR . '/' . $videoId)) {
                sendJson(400, ['error' => 'Selected video is not available on hosting storage.']);
            }
            $conv['summary']['codeStatus'] = 'approved';
            $conv['summary']['customCallVideoId'] = $videoId;
            $conv['summary']['customCallVideoFileName'] = mb_substr(trim((string) ($body['videoFileName'] ?? '')), 0, 200);
            $conv['summary']['customCallVideoMimeType'] = mb_substr(trim((string) ($body['videoMimeType'] ?? 'video/mp4')) ?: 'video/mp4', 0, 100);
            $conv['summary']['customCallDurationMin'] = max(1, min(180, (int) round((float) ($body['durationMin'] ?? 5))));
            $conv['summary']['customCallUsed'] = false;
            $conv['summary']['postCodeReplySent'] = false;
            $conv['summary']['customCallApprovedAt'] = $now;
        } elseif ($action === 'reject') {
            $conv['summary']['codeStatus'] = 'rejected';
        } elseif ($action === 'revoke') {
            $conv['summary']['codeStatus'] = 'none';
            $conv['summary']['customCallUsed'] = false;
        }
        $conv['summary']['updatedAt'] = $now;
        writeJsonFile(convFilePath($sessionId), $conv);
        return $conv['summary'];
    });

    sendJson(200, ['ok' => true, 'conversation' => $updated]);
}

// 10. Hosting Storage Stats for Admin dashboard
if ($method === 'GET' && $route === '/admin/storage-stats') {
    requireAdmin();
    $convFiles = glob(CONV_DIR . '/*.json') ?: [];
    $messagesCount = 0;
    $dataBytes = 0;
    foreach ($convFiles as $f) {
        $dataBytes += (int) @filesize($f);
        $d = readJsonFile($f, null);
        if (is_array($d['messages'] ?? null)) {
            $messagesCount += count($d['messages']);
        }
    }

    $mediaFiles = glob(MEDIA_DIR . '/*') ?: [];
    $mediaCount = 0;
    $mediaBytes = 0;
    foreach ($mediaFiles as $mf) {
        if (str_ends_with($mf, '.meta.json') || str_ends_with($mf, '.part')) {
            continue;
        }
        if (is_file($mf)) {
            $mediaCount++;
            $mediaBytes += (int) @filesize($mf);
        }
    }

    $gallery = readJsonFile(DATA_DIR . '/video_gallery.json', []);
    $installs = readJsonFile(DATA_DIR . '/pwa_installs.json', []);

    sendJson(200, [
        'backend' => 'hosting',
        'runtime' => 'php',
        'retention' => 'unlimited',
        'autoDelete24h' => false,
        'conversationsCount' => count($convFiles),
        'messagesCount' => $messagesCount,
        'mediaFilesCount' => $mediaCount,
        'totalMediaBytes' => $mediaBytes,
        'totalDataBytes' => $dataBytes + $mediaBytes,
        'galleryCount' => count(array_filter($gallery, 'is_array')),
        'installsCount' => count(array_filter($installs, 'is_array')),
    ]);
}

// 11. Admin Session Verification & Dynamic Authorized Emails
if ($method === 'POST' && $route === '/admin/verify-session') {
    requireAdmin();
    $emails = getAuthorizedAdminEmails();
    sendJson(200, [
        'ok' => true,
        'email' => (string) ($GLOBALS['VERIFIED_ADMIN_EMAIL'] ?: ($emails[0] ?? DEFAULT_ADMIN_EMAIL)),
        'adminEmails' => $emails,
        'projectId' => FIREBASE_PROJECT_ID,
    ]);
}

if ($method === 'GET' && $route === '/admin/authorized-emails') {
    requireAdmin();
    sendJson(200, [
        'adminEmails' => getAuthorizedAdminEmails(),
        'projectId' => FIREBASE_PROJECT_ID,
    ]);
}

if (($method === 'PUT' || $method === 'POST') && $route === '/admin/authorized-emails') {
    requireAdmin();
    $body = readJsonBody();
    $rawEmails = $body['adminEmails'] ?? null;
    if (!is_array($rawEmails)) {
        sendJson(400, ['error' => 'adminEmails array is required.']);
    }

    $cleaned = [];
    $seen = [];
    foreach ($rawEmails as $item) {
        if (!is_string($item)) {
            continue;
        }
        $email = strtolower(trim($item));
        if ($email === '') {
            continue;
        }
        if (!isValidEmailAddress($email)) {
            sendJson(400, ['error' => 'Invalid email address: ' . $item]);
        }
        if (!isset($seen[$email])) {
            $seen[$email] = true;
            $cleaned[] = $email;
        }
        if (count($cleaned) >= 5) {
            break;
        }
    }

    if (count($cleaned) === 0) {
        sendJson(400, ['error' => 'At least one valid admin email is required.']);
    }

    withFileLock('admin_auth', function () use ($cleaned) {
        writeJsonFile(ADMIN_AUTH_FILE, [
            'adminEmails' => $cleaned,
            'updatedAt' => nowMs(),
        ]);
    });
    @unlink(TOKEN_CACHE_FILE);

    sendJson(200, [
        'ok' => true,
        'adminEmails' => $cleaned,
    ]);
}

// 12. Android App (.apk) Upload Management & Customer Auto-Download
if ($method === 'GET' && $route === '/apk/info') {
    $norm = readNormalizedApkConfig();
    $cfg = $norm['config'];
    $available = !empty($cfg['enabled']) && !empty($norm['fileExists']) && $cfg['fileId'] !== '';
    $verStamp = (int) ($cfg['updatedAt'] ?: ($cfg['uploadedAt'] ?: 1));
    sendJson(200, [
        'available' => $available,
        'enabled' => (bool) $cfg['enabled'],
        'fileId' => $available ? $cfg['fileId'] : '',
        'fileName' => $available ? $cfg['fileName'] : '',
        'appName' => $cfg['appName'],
        'version' => $available ? $cfg['version'] : '',
        'releaseNote' => $available ? $cfg['releaseNote'] : '',
        'sizeBytes' => $available ? $cfg['sizeBytes'] : 0,
        'downloadCount' => $cfg['downloadCount'],
        'uploadedAt' => $available ? $cfg['uploadedAt'] : 0,
        'updatedAt' => $cfg['updatedAt'],
        'downloadUrl' => $available ? ('/api/apk/download?v=' . $verStamp) : '',
    ]);
}

if (($method === 'GET' || $method === 'HEAD') && $route === '/apk/download') {
    $isHead = $method === 'HEAD';
    $norm = readNormalizedApkConfig();
    $cfg = $norm['config'];
    if (empty($cfg['enabled']) || empty($norm['fileExists']) || $cfg['fileId'] === '') {
        sendJson(404, ['error' => 'Android APK is not currently available.']);
    }
    $filePath = MEDIA_DIR . '/' . $cfg['fileId'];
    if (!is_file($filePath)) {
        sendJson(404, ['error' => 'Android APK file not found.']);
    }

    if (function_exists('ini_set')) {
        @ini_set('zlib.output_compression', 'Off');
    }
    if (function_exists('apache_setenv')) {
        @apache_setenv('no-gzip', '1');
    }

    $safeName = sanitizeApkFileName($cfg['fileName']);
    $fileSize = (int) filesize($filePath);

    header('Accept-Ranges: bytes');
    header('Content-Type: application/vnd.android.package-archive');
    header('Content-Disposition: attachment; filename="' . $safeName . '"; filename*=UTF-8\'\'' . rawurlencode($safeName));
    header('X-Content-Type-Options: nosniff');
    header('Cache-Control: no-store, no-cache, must-revalidate');

    if ($fileSize === 0) {
        header('Content-Length: 0');
        http_response_code(200);
        exit;
    }

    $rangeHeader = $_SERVER['HTTP_RANGE'] ?? '';
    $start = 0;
    $end = $fileSize - 1;
    $status = 200;

    if (is_string($rangeHeader) && preg_match('/bytes=(\d*)-(\d*)/i', $rangeHeader, $m)) {
        $reqStart = $m[1] !== '' ? (int) $m[1] : null;
        $reqEnd = $m[2] !== '' ? (int) $m[2] : null;
        if ($reqStart === null && $reqEnd !== null) {
            $start = max(0, $fileSize - $reqEnd);
            $end = $fileSize - 1;
        } else {
            $start = $reqStart ?? 0;
            $end = $reqEnd !== null ? min($fileSize - 1, $reqEnd) : ($fileSize - 1);
        }
        if ($start > $end || $start >= $fileSize) {
            header("Content-Range: bytes */{$fileSize}");
            http_response_code(416);
            exit;
        }
        $status = 206;
        header("Content-Range: bytes {$start}-{$end}/{$fileSize}");
    }

    $length = $end - $start + 1;
    if (!$isHead && $start === 0 && ($length > 1024 || $fileSize <= 1024)) {
        withFileLock('apk_config', function () use ($cfg) {
            $latest = readJsonFile(APK_CONFIG_FILE, defaultApkConfig());
            if (($latest['fileId'] ?? '') === $cfg['fileId']) {
                $latest['downloadCount'] = max(0, (int) ($latest['downloadCount'] ?? 0)) + 1;
                writeJsonFile(APK_CONFIG_FILE, $latest);
            }
        });
    }

    header('Content-Length: ' . $length);
    http_response_code($status);
    if ($isHead) {
        exit;
    }

    $fp = @fopen($filePath, 'rb');
    if (!$fp) {
        exit;
    }
    @set_time_limit(0);
    fseek($fp, $start);
    $remaining = $length;
    $chunkSize = 65536;
    while ($remaining > 0 && !feof($fp) && !connection_aborted()) {
        $readLen = min($chunkSize, $remaining);
        $buf = fread($fp, $readLen);
        if ($buf === false || $buf === '') {
            break;
        }
        echo $buf;
        $remaining -= strlen($buf);
    }
    fclose($fp);
    exit;
}

if ($method === 'GET' && $route === '/admin/apk') {
    requireAdmin();
    $norm = readNormalizedApkConfig();
    $cfg = $norm['config'];
    $available = !empty($cfg['enabled']) && !empty($norm['fileExists']) && $cfg['fileId'] !== '';
    $verStamp = (int) ($cfg['updatedAt'] ?: ($cfg['uploadedAt'] ?: 1));
    sendJson(200, array_merge($cfg, [
        'available' => $available,
        'downloadUrl' => $available ? ('/api/apk/download?v=' . $verStamp) : '',
    ]));
}

if (($method === 'PUT' || $method === 'POST') && $route === '/admin/apk') {
    requireAdmin();
    $body = readJsonBody();
    $nextFileId = trim((string) ($body['fileId'] ?? ''));
    $actualSize = 0;

    if ($nextFileId !== '') {
        if (!preg_match('/^apk_[a-zA-Z0-9_-]{6,120}$/', $nextFileId)) {
            sendJson(400, ['error' => 'Invalid APK file identifier.']);
        }
        $fp = MEDIA_DIR . '/' . $nextFileId;
        if (!is_file($fp)) {
            sendJson(400, ['error' => 'Uploaded APK file was not found on hosting storage.']);
        }
        if (!verifyApkZipSignature($fp)) {
            deleteMediaFiles($nextFileId);
            sendJson(400, ['error' => 'Uploaded file is not a valid Android .apk package.']);
        }
        $actualSize = (int) filesize($fp);
    }

    $saved = withFileLock('apk_config', function () use ($body, $nextFileId, $actualSize) {
        $prev = readJsonFile(APK_CONFIG_FILE, defaultApkConfig());
        $now = nowMs();
        $prevFileId = trim((string) ($prev['fileId'] ?? ''));
        $fileChanged = $nextFileId !== '' && $nextFileId !== $prevFileId;

        $next = [
            'enabled' => $nextFileId !== '' ? (bool) ($body['enabled'] ?? true) : false,
            'fileId' => $nextFileId,
            'fileName' => $nextFileId !== '' ? sanitizeApkFileName($body['fileName'] ?? ($prev['fileName'] ?? '')) : '',
            'appName' => mb_substr(trim((string) ($body['appName'] ?? '')), 0, 64),
            'version' => mb_substr(trim((string) ($body['version'] ?? '')), 0, 32),
            'releaseNote' => mb_substr(trim((string) ($body['releaseNote'] ?? '')), 0, 400),
            'sizeBytes' => $nextFileId !== '' ? $actualSize : 0,
            'downloadCount' => $fileChanged ? 0 : max(0, (int) ($prev['downloadCount'] ?? 0)),
            'uploadedAt' => $fileChanged ? $now : max(0, (int) ($prev['uploadedAt'] ?? ($nextFileId !== '' ? $now : 0))),
            'updatedAt' => $now,
        ];
        writeJsonFile(APK_CONFIG_FILE, $next);
        if ($prevFileId !== '' && $prevFileId !== $nextFileId) {
            deleteMediaFiles($prevFileId);
        }
        return $next;
    });

    $available = !empty($saved['enabled']) && $saved['fileId'] !== '';
    $verStamp = (int) ($saved['updatedAt'] ?: ($saved['uploadedAt'] ?: 1));
    sendJson(200, array_merge($saved, [
        'available' => $available,
        'downloadUrl' => $available ? ('/api/apk/download?v=' . $verStamp) : '',
    ]));
}

if ($method === 'DELETE' && $route === '/admin/apk') {
    requireAdmin();
    withFileLock('apk_config', function () {
        $prev = readJsonFile(APK_CONFIG_FILE, defaultApkConfig());
        $prevFileId = trim((string) ($prev['fileId'] ?? ''));
        if ($prevFileId !== '') {
            deleteMediaFiles($prevFileId);
        }
        $empty = defaultApkConfig();
        $empty['updatedAt'] = nowMs();
        writeJsonFile(APK_CONFIG_FILE, $empty);
    });
    sendJson(200, ['ok' => true]);
}

// 13. Android Guest Device & FCM Token Registration + Admin FCM Status
if ($method === 'POST' && $route === '/devices/register') {
    $body = readJsonBody();
    $deviceId = trim((string) ($body['deviceId'] ?? ''));
    $fcmToken = trim((string) ($body['fcmToken'] ?? ''));
    $requestedSessionId = trim((string) ($body['sessionId'] ?? ''));
    $appVersion = mb_substr(trim((string) ($body['appVersion'] ?? '')), 0, 32);
    $platform = ($body['platform'] ?? 'android') === 'android' ? 'android' : 'android';
    $deliveryMode = ($body['deliveryMode'] ?? 'hybrid') === 'data_only' ? 'data_only' : 'hybrid';

    if (!isValidDeviceId($deviceId)) {
        sendJson(400, ['error' => 'Invalid deviceId.']);
    }
    if (!isValidFcmToken($fcmToken)) {
        sendJson(400, ['error' => 'Invalid fcmToken.']);
    }
    if ($requestedSessionId !== '' && !isValidSessionId($requestedSessionId)) {
        sendJson(400, ['error' => 'Invalid sessionId.']);
    }
    if (!checkDeviceRegisterRateLimit($deviceId)) {
        sendJson(429, ['error' => 'Too many device registration attempts. Please try again shortly.']);
    }

    // Deduplicate if the same physical fcmToken was previously associated with a different deviceId
    $idxPath = fcmTokenIndexPath($fcmToken);
    $existingIdx = readJsonFile($idxPath, null);
    if (is_array($existingIdx)) {
        $prevOwnerDeviceId = (string) ($existingIdx['deviceId'] ?? '');
        if ($prevOwnerDeviceId !== '' && $prevOwnerDeviceId !== $deviceId && isValidDeviceId($prevOwnerDeviceId)) {
            removeStaleDeviceToken($prevOwnerDeviceId, $fcmToken);
        }
    }

    $saved = withFileLock('dev_' . $deviceId, function () use (
        $deviceId,
        $fcmToken,
        $requestedSessionId,
        $appVersion,
        $platform,
        $deliveryMode
    ) {
        $path = deviceFilePath($deviceId);
        $prev = readJsonFile($path, null);
        $now = nowMs();

        $prevSessionId = is_array($prev) ? trim((string) ($prev['sessionId'] ?? '')) : '';
        $prevToken = is_array($prev) ? trim((string) ($prev['fcmToken'] ?? '')) : '';

        // Preserve existing conversation sessionId on background token refresh when sessionId is omitted
        if ($requestedSessionId !== '') {
            $effectiveSessionId = $requestedSessionId;
        } elseif ($prevSessionId !== '' && isValidSessionId($prevSessionId)) {
            $effectiveSessionId = $prevSessionId;
        } else {
            $effectiveSessionId = 'cust_' . bin2hex(random_bytes(16));
        }

        if ($prevToken !== '' && $prevToken !== $fcmToken) {
            $oldIdxPath = fcmTokenIndexPath($prevToken);
            $oldIdx = readJsonFile($oldIdxPath, null);
            if (is_array($oldIdx) && ($oldIdx['deviceId'] ?? '') === $deviceId) {
                @unlink($oldIdxPath);
            }
        }

        if ($prevSessionId !== '' && $prevSessionId !== $effectiveSessionId) {
            detachDeviceFromSession($prevSessionId, $deviceId);
        }

        $record = [
            'deviceId' => $deviceId,
            'fcmToken' => $fcmToken,
            'sessionId' => $effectiveSessionId,
            'platform' => $platform,
            'deliveryMode' => $deliveryMode,
            'appVersion' => $appVersion,
            'createdAt' => is_array($prev) && !empty($prev['createdAt']) ? (int) $prev['createdAt'] : $now,
            'updatedAt' => $now,
        ];
        if (is_array($prev) && !empty($prev['lastSuccessAt'])) {
            $record['lastSuccessAt'] = (int) $prev['lastSuccessAt'];
        }

        writeJsonFile($path, $record);
        writeJsonFile(fcmTokenIndexPath($fcmToken), [
            'deviceId' => $deviceId,
            'sessionId' => $effectiveSessionId,
            'updatedAt' => $now,
        ]);
        attachDeviceToSession($effectiveSessionId, $deviceId);

        return $record;
    });

    sendJson(200, [
        'ok' => true,
        'deviceId' => $saved['deviceId'],
        'sessionId' => $saved['sessionId'],
        'platform' => $saved['platform'],
        'deliveryMode' => $saved['deliveryMode'],
        'updatedAt' => $saved['updatedAt'],
    ]);
}

if ($method === 'POST' && $route === '/devices/unregister') {
    $body = readJsonBody();
    $deviceId = trim((string) ($body['deviceId'] ?? ''));
    $fcmToken = trim((string) ($body['fcmToken'] ?? ''));
    if (!isValidDeviceId($deviceId)) {
        sendJson(400, ['error' => 'Invalid deviceId.']);
    }
    removeStaleDeviceToken($deviceId, $fcmToken);
    sendJson(200, ['ok' => true]);
}

if ($method === 'GET' && $route === '/admin/fcm/status') {
    requireAdmin();
    $saResult = loadFirebaseServiceAccount();
    $sa = $saResult['credentials'];
    $deviceFiles = glob(DEVICES_DIR . '/*.json') ?: [];
    $adminDeviceFiles = glob(ADMIN_DEVICES_DIR . '/*.json') ?: [];
    $sessionDeviceFiles = glob(SESSION_DEVICES_DIR . '/*.json') ?: [];

    sendJson(200, [
        'configured' => is_array($sa),
        'source' => $saResult['source'],
        'projectId' => is_array($sa) ? $sa['project_id'] : FIREBASE_PROJECT_ID,
        'phpExtensions' => [
            'openssl' => function_exists('openssl_sign'),
            'curl' => function_exists('curl_init'),
        ],
        'registeredDevicesCount' => count($deviceFiles),
        'registeredAdminDevicesCount' => count($adminDeviceFiles),
        'linkedConversationsCount' => count($sessionDeviceFiles),
    ]);
}

// 14. Admin API Keys, CORS Origins, Admin Device Push & Live Events
if ($method === 'GET' && $route === '/admin/api-keys') {
    requireAdmin();
    $store = readJsonFile(ADMIN_API_KEYS_FILE, []);
    $rawKeys = is_array($store['keys'] ?? null) ? $store['keys'] : [];
    $keys = [];
    foreach ($rawKeys as $k) {
        if (!is_array($k)) {
            continue;
        }
        $entry = [
            'id' => (string) ($k['id'] ?? ''),
            'label' => (string) ($k['label'] ?? 'Admin Companion App'),
            'keyPrefix' => (string) ($k['keyPrefix'] ?? 'pza_adm_...'),
            'createdAt' => (int) ($k['createdAt'] ?? 0),
            'createdByEmail' => (string) ($k['createdByEmail'] ?? DEFAULT_ADMIN_EMAIL),
        ];
        if (!empty($k['lastUsedAt'])) {
            $entry['lastUsedAt'] = (int) $k['lastUsedAt'];
        }
        $keys[] = $entry;
    }
    usort($keys, static fn($a, $b) => ((int) $b['createdAt']) <=> ((int) $a['createdAt']));

    $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ||
        (strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https');
    $host = trim((string) ($_SERVER['HTTP_HOST'] ?? ''));
    $serverOrigin = $host !== '' ? (($isHttps ? 'https://' : 'http://') . $host) : '';

    sendJson(200, [
        'keys' => $keys,
        'allowedOrigins' => getConfiguredCorsOrigins(),
        'serverOrigin' => $serverOrigin,
    ]);
}

if ($method === 'POST' && $route === '/admin/api-keys') {
    requireAdmin();
    $body = readJsonBody();
    $label = mb_substr(trim((string) ($body['label'] ?? '')), 0, 64) ?: 'Admin Companion App';
    $rawKey = 'pza_adm_' . bin2hex(random_bytes(32));
    $keyHash = hash('sha256', $rawKey);
    $now = nowMs();
    $createdBy = (string) ($GLOBALS['VERIFIED_ADMIN_EMAIL'] ?: DEFAULT_ADMIN_EMAIL);

    $record = [
        'id' => 'key_' . bin2hex(random_bytes(6)),
        'label' => $label,
        'keyPrefix' => substr($rawKey, 0, 16) . '...',
        'keyHash' => $keyHash,
        'createdAt' => $now,
        'createdByEmail' => $createdBy,
    ];

    withFileLock('admin_api_keys', function () use ($record) {
        $store = readJsonFile(ADMIN_API_KEYS_FILE, []);
        $list = is_array($store['keys'] ?? null) ? $store['keys'] : [];
        array_unshift($list, $record);
        if (count($list) > 20) {
            $list = array_slice($list, 0, 20);
        }
        writeJsonFile(ADMIN_API_KEYS_FILE, ['keys' => $list]);
    });

    sendJson(200, [
        'ok' => true,
        'rawKey' => $rawKey,
        'key' => [
            'id' => $record['id'],
            'label' => $record['label'],
            'keyPrefix' => $record['keyPrefix'],
            'createdAt' => $record['createdAt'],
            'createdByEmail' => $record['createdByEmail'],
        ],
    ]);
}

if (preg_match('#^/admin/api-keys/([a-zA-Z0-9_-]+)$#', $route, $m) && $method === 'DELETE') {
    requireAdmin();
    $keyId = $m[1];
    if (!isValidId($keyId)) {
        sendJson(400, ['error' => 'Invalid API key ID.']);
    }

    withFileLock('admin_api_keys', function () use ($keyId) {
        $store = readJsonFile(ADMIN_API_KEYS_FILE, []);
        $list = is_array($store['keys'] ?? null) ? $store['keys'] : [];
        $next = array_values(array_filter($list, static fn($k) => is_array($k) && ($k['id'] ?? '') !== $keyId));
        writeJsonFile(ADMIN_API_KEYS_FILE, ['keys' => $next]);
    });

    sendJson(200, ['ok' => true]);
}

if ($method === 'PUT' && $route === '/admin/cors-origins') {
    requireAdmin();
    $body = readJsonBody();
    $rawList = $body['allowedOrigins'] ?? null;
    if (!is_array($rawList)) {
        sendJson(400, ['error' => 'allowedOrigins array is required.']);
    }

    $cleaned = [];
    $seen = [];
    foreach ($rawList as $rawItem) {
        if (!is_string($rawItem)) {
            continue;
        }
        $trimmed = trim($rawItem);
        if ($trimmed === '') {
            continue;
        }
        $norm = normalizeOriginValue($trimmed);
        if ($norm === '') {
            sendJson(400, ['error' => 'Invalid origin URL: ' . $trimmed . '. Use https://domain.com (or http://localhost:port).']);
        }
        if (!isset($seen[$norm])) {
            $seen[$norm] = true;
            $cleaned[] = $norm;
        }
        if (count($cleaned) >= 25) {
            break;
        }
    }

    withFileLock('admin_cors', function () use ($cleaned) {
        writeJsonFile(ADMIN_CORS_FILE, [
            'allowedOrigins' => $cleaned,
            'updatedAt' => nowMs(),
        ]);
    });

    sendJson(200, ['ok' => true, 'allowedOrigins' => $cleaned]);
}

if ($method === 'POST' && $route === '/admin/devices/register') {
    requireAdmin();
    $body = readJsonBody();
    $deviceId = trim((string) ($body['deviceId'] ?? ''));
    $fcmToken = trim((string) ($body['fcmToken'] ?? ''));
    $platform = ($body['platform'] ?? 'android') === 'web' ? 'web' : 'android';
    $deliveryMode = ($body['deliveryMode'] ?? 'hybrid') === 'data_only' ? 'data_only' : 'hybrid';
    $appVersion = mb_substr(trim((string) ($body['appVersion'] ?? '')), 0, 32);
    $deviceLabel = mb_substr(trim((string) ($body['deviceLabel'] ?? '')), 0, 64) ?: 'Admin Device';

    if (!isValidDeviceId($deviceId)) {
        sendJson(400, ['error' => 'Invalid deviceId (16-64 chars alphanumeric/_/-).']);
    }
    if (!isValidFcmToken($fcmToken)) {
        sendJson(400, ['error' => 'Invalid fcmToken.']);
    }

    $existingFiles = glob(ADMIN_DEVICES_DIR . '/*.json') ?: [];
    foreach ($existingFiles as $file) {
        $otherId = basename($file, '.json');
        if ($otherId === $deviceId) {
            continue;
        }
        $other = readJsonFile($file, null);
        if (is_array($other) && ($other['fcmToken'] ?? '') === $fcmToken) {
            removeStaleAdminDevice($otherId, $fcmToken);
        }
    }

    $saved = withFileLock('adm_dev_' . $deviceId, function () use ($deviceId, $fcmToken, $platform, $deliveryMode, $appVersion, $deviceLabel) {
        $fp = adminDeviceFilePath($deviceId);
        $prev = readJsonFile($fp, null);
        $now = nowMs();
        $rec = [
            'deviceId' => $deviceId,
            'fcmToken' => $fcmToken,
            'platform' => $platform,
            'deliveryMode' => $deliveryMode,
            'appVersion' => $appVersion,
            'deviceLabel' => $deviceLabel,
            'createdAt' => is_array($prev) && !empty($prev['createdAt']) ? (int) $prev['createdAt'] : $now,
            'updatedAt' => $now,
        ];
        if (is_array($prev) && !empty($prev['lastSuccessAt'])) {
            $rec['lastSuccessAt'] = (int) $prev['lastSuccessAt'];
        }
        writeJsonFile($fp, $rec);
        return $rec;
    });

    sendJson(200, [
        'ok' => true,
        'deviceId' => $saved['deviceId'],
        'platform' => $saved['platform'],
        'deliveryMode' => $saved['deliveryMode'],
        'updatedAt' => $saved['updatedAt'],
    ]);
}

if ($method === 'POST' && $route === '/admin/devices/unregister') {
    requireAdmin();
    $body = readJsonBody();
    $deviceId = trim((string) ($body['deviceId'] ?? ''));
    $fcmToken = trim((string) ($body['fcmToken'] ?? ''));
    if (!isValidDeviceId($deviceId)) {
        sendJson(400, ['error' => 'Invalid deviceId.']);
    }
    removeStaleAdminDevice($deviceId, $fcmToken);
    sendJson(200, ['ok' => true]);
}

if ($method === 'GET' && $route === '/admin/events') {
    requireAdmin();
    $since = max(0, (int) ($_GET['since'] ?? 0));
    $now = nowMs();

    $eventStore = readJsonFile(ADMIN_EVENTS_FILE, []);
    $allEvents = is_array($eventStore['events'] ?? null) ? $eventStore['events'] : [];
    if ($since > 0) {
        $filteredEvents = array_values(array_filter(
            $allEvents,
            static fn($e) => is_array($e) && ((int) ($e['createdAt'] ?? 0)) > $since
        ));
    } else {
        $filteredEvents = array_slice($allEvents, -30);
    }

    $unreadTotal = 0;
    $pendingCodesCount = 0;
    $activeCallsCount = 0;
    $convFiles = glob(CONV_DIR . '/*.json') ?: [];
    foreach ($convFiles as $file) {
        $data = readJsonFile($file, null);
        if (!is_array($data) || !is_array($data['summary'] ?? null)) {
            continue;
        }
        $summary = sanitizeSummaryForRead($data['summary'], $now);
        if (empty($summary['blocked'])) {
            $unreadTotal += (int) ($summary['unreadByAdmin'] ?? 0);
        }
        if (($summary['codeStatus'] ?? '') === 'pending') {
            $pendingCodesCount++;
        }
        if (!empty($summary['activeCallType']) && empty($summary['blocked'])) {
            $activeCallsCount++;
        }
    }

    sendJson(200, [
        'events' => $filteredEvents,
        'unreadTotal' => $unreadTotal,
        'pendingCodesCount' => $pendingCodesCount,
        'activeCallsCount' => $activeCallsCount,
        'serverNow' => $now,
    ]);
}

sendJson(404, ['error' => 'API route not found: ' . $route]);
