import express from 'express';
import type {Request, Response} from 'express';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const HOST = '0.0.0.0';
const ADMIN_EMAIL = 'gameghor45@gmail.com';
const DATA_DIR = path.join(__dirname, 'data');
const CONNECTIONS_FILE = path.join(DATA_DIR, 'firebase-connections.json');
const APPLET_CONFIG_FILE = path.join(__dirname, 'firebase-applet-config.json');
const FIRESTORE_RULES_FILE = path.join(__dirname, 'firestore.rules');

export interface StoredFirebaseConnection {
  id: string;
  label: string;
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  messagingSenderId: string;
  measurementId: string;
  oAuthClientId: string;
  recaptchaSiteKey: string;
  createdAt: number;
  updatedAt: number;
}

interface ConnectionsRegistry {
  activeId: string;
  connections: StoredFirebaseConnection[];
  updatedAt: number;
}

const DEFAULT_CONNECTIONS: ConnectionsRegistry = {
  activeId: 'conn_wrbapp_d935d',
  updatedAt: Date.now(),
  connections: [
    {
      id: 'conn_wrbapp_d935d',
      label: 'Primary Firebase (wrbapp-d935d)',
      projectId: 'wrbapp-d935d',
      appId: '1:764306020253:web:cf28ac433c35d822500174',
      apiKey: 'AIzaSyA-K4PApysOTuTlASdQiT6YbbCu1xQHvmM',
      authDomain: 'wrbapp-d935d.firebaseapp.com',
      firestoreDatabaseId: '(default)',
      storageBucket: 'wrbapp-d935d.firebasestorage.app',
      messagingSenderId: '764306020253',
      measurementId: 'G-TEQX03DNY6',
      oAuthClientId: '',
      recaptchaSiteKey: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    {
      id: 'conn_gen_lang_client_0471985658',
      label: 'Previous Firebase (gen-lang-client-0471985658)',
      projectId: 'gen-lang-client-0471985658',
      appId: '1:594511054044:web:665158470902ce915da019',
      apiKey: 'AIzaSyCCyW2JRIAG8-Y0bAdjkjSzIJ1NcGYZxhg',
      authDomain: 'gen-lang-client-0471985658.firebaseapp.com',
      firestoreDatabaseId: 'ai-studio-messages-f766f098-da33-4fd8-908e-89beb1bdd879',
      storageBucket: 'gen-lang-client-0471985658.firebasestorage.app',
      messagingSenderId: '594511054044',
      measurementId: '',
      oAuthClientId:
        '594511054044-knk7f13lrc4jbc49tr93cp0vsm0l3nke.apps.googleusercontent.com',
      recaptchaSiteKey: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ],
};

function sanitizeString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function validateConnectionInput(
  body: unknown,
): {error?: string; data?: Omit<StoredFirebaseConnection, 'id' | 'createdAt' | 'updatedAt'>} {
  if (!body || typeof body !== 'object') {
    return {error: 'Invalid request payload.'};
  }
  const raw = body as Record<string, unknown>;
  const projectId = sanitizeString(raw.projectId, 128);
  const apiKey = sanitizeString(raw.apiKey, 256);
  const appId = sanitizeString(raw.appId, 256);
  const authDomain =
    sanitizeString(raw.authDomain, 256) ||
    (projectId ? `${projectId}.firebaseapp.com` : '');
  const firestoreDatabaseId =
    sanitizeString(raw.firestoreDatabaseId, 128) || '(default)';
  const label =
    sanitizeString(raw.label, 80) || (projectId ? `Firebase (${projectId})` : '');
  const storageBucket =
    sanitizeString(raw.storageBucket, 256) ||
    (projectId ? `${projectId}.firebasestorage.app` : '');
  const messagingSenderId = sanitizeString(raw.messagingSenderId, 64);
  const measurementId = sanitizeString(raw.measurementId, 64);
  const oAuthClientId = sanitizeString(raw.oAuthClientId, 256);
  const recaptchaSiteKey = sanitizeString(raw.recaptchaSiteKey, 256);

  if (!projectId || !/^[a-z0-9-]+$/.test(projectId)) {
    return {
      error:
        'Invalid projectId. Use lowercase letters, numbers, and hyphens only.',
    };
  }
  if (!apiKey || apiKey.length < 10) {
    return {error: 'Valid Firebase apiKey is required.'};
  }
  if (!appId || appId.length < 8) {
    return {error: 'Valid Firebase appId is required.'};
  }
  if (!authDomain || !/^[a-zA-Z0-9.-]+$/.test(authDomain)) {
    return {error: 'Valid Firebase authDomain is required.'};
  }
  if (
    firestoreDatabaseId !== '(default)' &&
    !/^[a-zA-Z0-9_-]{1,128}$/.test(firestoreDatabaseId)
  ) {
    return {
      error:
        'Invalid firestoreDatabaseId. Use "(default)" or an alphanumeric/hyphen database ID.',
    };
  }

  return {
    data: {
      label,
      projectId,
      appId,
      apiKey,
      authDomain,
      firestoreDatabaseId,
      storageBucket,
      messagingSenderId,
      measurementId,
      oAuthClientId,
      recaptchaSiteKey,
    },
  };
}

async function readRegistry(): Promise<ConnectionsRegistry> {
  try {
    const raw = await fs.readFile(CONNECTIONS_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as ConnectionsRegistry;
    if (
      parsed &&
      Array.isArray(parsed.connections) &&
      parsed.connections.length > 0
    ) {
      const activeExists = parsed.connections.some(
        (c) => c.id === parsed.activeId,
      );
      return {
        activeId: activeExists ? parsed.activeId : parsed.connections[0].id,
        connections: parsed.connections,
        updatedAt:
          typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      };
    }
  } catch {
    // Initialize default file on first run
  }
  await writeRegistry(DEFAULT_CONNECTIONS);
  return DEFAULT_CONNECTIONS;
}

async function writeRegistry(registry: ConnectionsRegistry): Promise<void> {
  await fs.mkdir(DATA_DIR, {recursive: true});
  await fs.writeFile(
    CONNECTIONS_FILE,
    JSON.stringify(registry, null, 2),
    'utf-8',
  );
}

async function syncAppletConfigFile(
  conn: StoredFirebaseConnection,
): Promise<void> {
  try {
    const payload = {
      projectId: conn.projectId,
      appId: conn.appId,
      apiKey: conn.apiKey,
      authDomain: conn.authDomain,
      firestoreDatabaseId: conn.firestoreDatabaseId || '(default)',
      storageBucket: conn.storageBucket || '',
      messagingSenderId: conn.messagingSenderId || '',
      measurementId: conn.measurementId || '',
      oAuthClientId: conn.oAuthClientId || '',
      recaptchaSiteKey: conn.recaptchaSiteKey || '',
    };
    await fs.writeFile(
      APPLET_CONFIG_FILE,
      `${JSON.stringify(payload, null, 2)}\n`,
      'utf-8',
    );
  } catch {
    // Non-fatal if running in read-only filesystem
  }
}

function extractJwtAudience(token: string): string | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const decoded = Buffer.from(padded, 'base64').toString('utf-8');
    const payload = JSON.parse(decoded) as {aud?: unknown};
    return typeof payload.aud === 'string' ? payload.aud : null;
  } catch {
    return null;
  }
}

async function verifyAdminRequest(
  req: Request,
  registry: ConnectionsRegistry,
): Promise<{ok: boolean; status: number; error?: string}> {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : '';
  if (!token) {
    return {ok: false, status: 401, error: 'Missing admin authorization token.'};
  }

  const aud = extractJwtAudience(token);
  const candidateKeys: string[] = [];

  if (aud) {
    for (const conn of registry.connections) {
      if (conn.projectId === aud && conn.apiKey) {
        candidateKeys.push(conn.apiKey);
      }
    }
  }
  const activeConn = registry.connections.find(
    (c) => c.id === registry.activeId,
  );
  if (activeConn?.apiKey && !candidateKeys.includes(activeConn.apiKey)) {
    candidateKeys.push(activeConn.apiKey);
  }

  if (candidateKeys.length === 0) {
    return {
      ok: false,
      status: 403,
      error: 'No trusted Firebase project matched this token.',
    };
  }

  for (const apiKey of candidateKeys) {
    try {
      const lookupRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({idToken: token}),
        },
      );
      if (!lookupRes.ok) continue;
      const json = (await lookupRes.json()) as {
        users?: Array<{email?: string; emailVerified?: boolean}>;
      };
      const user = json.users?.[0];
      if (
        user &&
        typeof user.email === 'string' &&
        user.email.toLowerCase() === ADMIN_EMAIL.toLowerCase() &&
        user.emailVerified === true
      ) {
        return {ok: true, status: 200};
      }
      return {
        ok: false,
        status: 403,
        error: `Signed-in account (${user?.email || 'unknown'}) is not the authorized admin.`,
      };
    } catch {
      // Try next trusted candidate key
    }
  }

  return {
    ok: false,
    status: 401,
    error: 'Failed to verify admin Google ID token.',
  };
}

function buildPublicRegistryPayload(registry: ConnectionsRegistry) {
  const activeConfig =
    registry.connections.find((c) => c.id === registry.activeId) ??
    registry.connections[0];
  return {
    activeId: activeConfig.id,
    activeConfig,
    connections: registry.connections,
    updatedAt: registry.updatedAt,
  };
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({limit: '64kb'}));

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    next();
  });

  app.get('/api/firebase-connections', async (_req: Request, res: Response) => {
    try {
      const registry = await readRegistry();
      res.json(buildPublicRegistryPayload(registry));
    } catch {
      res.status(500).json({error: 'Failed to load Firebase connections.'});
    }
  });

  app.get('/api/firestore-rules', async (_req: Request, res: Response) => {
    try {
      const rules = await fs.readFile(FIRESTORE_RULES_FILE, 'utf-8');
      res.json({rules});
    } catch {
      res.status(404).json({error: 'firestore.rules file not found.'});
    }
  });

  app.post('/api/firebase-connections', async (req: Request, res: Response) => {
    try {
      const registry = await readRegistry();
      const authCheck = await verifyAdminRequest(req, registry);
      if (!authCheck.ok) {
        res.status(authCheck.status).json({error: authCheck.error});
        return;
      }

      const validated = validateConnectionInput(req.body);
      if (!validated.data) {
        res.status(400).json({error: validated.error || 'Invalid config.'});
        return;
      }

      const activate = Boolean((req.body as {activate?: unknown})?.activate);
      const now = Date.now();
      const slug = validated.data.projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const id = `conn_${slug}_${now.toString(36)}`;

      const created: StoredFirebaseConnection = {
        id,
        ...validated.data,
        createdAt: now,
        updatedAt: now,
      };

      const nextRegistry: ConnectionsRegistry = {
        activeId: activate ? created.id : registry.activeId,
        connections: [...registry.connections, created],
        updatedAt: now,
      };

      await writeRegistry(nextRegistry);
      if (activate) {
        await syncAppletConfigFile(created);
      }
      res.status(201).json(buildPublicRegistryPayload(nextRegistry));
    } catch {
      res.status(500).json({error: 'Failed to save Firebase connection.'});
    }
  });

  app.post(
    '/api/firebase-connections/:id/activate',
    async (req: Request, res: Response) => {
      try {
        const registry = await readRegistry();
        const authCheck = await verifyAdminRequest(req, registry);
        if (!authCheck.ok) {
          res.status(authCheck.status).json({error: authCheck.error});
          return;
        }

        const targetId = sanitizeString(req.params.id, 128);
        const target = registry.connections.find((c) => c.id === targetId);
        if (!target) {
          res.status(404).json({error: 'Firebase connection not found.'});
          return;
        }

        const now = Date.now();
        const nextRegistry: ConnectionsRegistry = {
          activeId: target.id,
          connections: registry.connections.map((c) =>
            c.id === target.id ? {...c, updatedAt: now} : c,
          ),
          updatedAt: now,
        };

        await writeRegistry(nextRegistry);
        await syncAppletConfigFile(target);
        res.json(buildPublicRegistryPayload(nextRegistry));
      } catch {
        res.status(500).json({error: 'Failed to activate Firebase connection.'});
      }
    },
  );

  app.delete(
    '/api/firebase-connections/:id',
    async (req: Request, res: Response) => {
      try {
        const registry = await readRegistry();
        const authCheck = await verifyAdminRequest(req, registry);
        if (!authCheck.ok) {
          res.status(authCheck.status).json({error: authCheck.error});
          return;
        }

        const targetId = sanitizeString(req.params.id, 128);
        if (targetId === registry.activeId) {
          res.status(400).json({
            error:
              'Cannot delete the currently active Firebase connection. Switch to another connection first.',
          });
          return;
        }
        if (registry.connections.length <= 1) {
          res.status(400).json({
            error: 'At least one Firebase connection must remain.',
          });
          return;
        }

        const filtered = registry.connections.filter((c) => c.id !== targetId);
        if (filtered.length === registry.connections.length) {
          res.status(404).json({error: 'Firebase connection not found.'});
          return;
        }

        const nextRegistry: ConnectionsRegistry = {
          activeId: registry.activeId,
          connections: filtered,
          updatedAt: Date.now(),
        };

        await writeRegistry(nextRegistry);
        res.json(buildPublicRegistryPayload(nextRegistry));
      } catch {
        res.status(500).json({error: 'Failed to remove Firebase connection.'});
      }
    },
  );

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
