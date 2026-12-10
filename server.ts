import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import dotenv from 'dotenv';
import express, {type NextFunction, type Request, type Response} from 'express';
import {createServer as createViteServer} from 'vite';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const MAX_BODY_BYTES = 128 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_WRITES = 60;
const PYTHON_API_URL = process.env.PYTHON_API_URL || '';

const writeBuckets = new Map<string, number[]>();

function isRateLimited(ip: string): {limited: boolean; retryAfterSec: number} {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  if (writeBuckets.size > 1000) {
    for (const [key, list] of writeBuckets.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        writeBuckets.delete(key);
      } else {
        writeBuckets.set(key, fresh);
      }
    }
  }
  const timestamps = (writeBuckets.get(ip) ?? []).filter((ts) => ts > cutoff);
  if (timestamps.length >= RATE_LIMIT_MAX_WRITES) {
    const oldest = timestamps[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000));
    writeBuckets.set(ip, timestamps);
    return {limited: true, retryAfterSec};
  }
  timestamps.push(now);
  writeBuckets.set(ip, timestamps);
  return {limited: false, retryAfterSec: 0};
}

interface BridgeResponse {
  status_code: number;
  body: Record<string, unknown>;
}

function invokePythonBridge(payload: Record<string, unknown>): Promise<BridgeResponse> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-m', 'backend.app.cli_bridge'], {
      cwd: __dirname,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Python engine timeout'));
    }, 8000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`Python bridge exited with ${code}: ${stderr.slice(0, 200)}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as BridgeResponse;
        resolve(parsed);
      } catch {
        reject(new Error('Invalid JSON output from Python bridge'));
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

async function tryFastApiForward(
  req: Request,
  targetPath: string,
): Promise<{ok: true; status: number; data: unknown} | {ok: false}> {
  if (!PYTHON_API_URL) {
    return {ok: false};
  }
  try {
    const url = new URL(targetPath, PYTHON_API_URL);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return {ok: false};
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const forwardHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (typeof req.headers.authorization === 'string') {
      forwardHeaders.Authorization = req.headers.authorization;
    }
    const idemHeader = req.headers['x-idempotency-key'];
    if (typeof idemHeader === 'string') {
      forwardHeaders['X-Idempotency-Key'] = idemHeader;
    }
    const response = await fetch(url.toString(), {
      method: req.method,
      headers: forwardHeaders,
      body: req.method === 'POST' ? JSON.stringify(req.body ?? {}) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data: unknown = await response.json();
    return {ok: true, status: response.status, data};
  } catch {
    return {ok: false};
  }
}

async function dispatchBackend(
  req: Request,
  res: Response,
  bridgePayload: Record<string, unknown>,
  fastApiPath: string,
): Promise<void> {
  const forwarded = await tryFastApiForward(req, fastApiPath);
  if (forwarded.ok) {
    res.status(forwarded.status).json(forwarded.data);
    return;
  }

  try {
    const result = await invokePythonBridge(bridgePayload);
    res.status(result.status_code).json(result.body);
  } catch {
    res.status(503).json({
      detail: 'Mesin pakar Python tidak dapat diakses saat ini. Periksa layanan backend.',
    });
  }
}

async function createApp(): Promise<void> {
  const app = express();

  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
  });

  app.use(express.json({limit: MAX_BODY_BYTES}));

  app.use(
    (
      err: Error & {type?: string; status?: number},
      _req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      if (err?.type === 'entity.too.large' || err?.status === 413) {
        res.status(413).json({detail: 'Ukuran payload permintaan melebihi batas maksimum 128 KB.'});
        return;
      }
      if (err instanceof SyntaxError && 'body' in err) {
        res.status(400).json({detail: 'Format JSON permintaan tidak valid.'});
        return;
      }
      next(err);
    },
  );

  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'POST' || req.method === 'DELETE') {
      const ip = req.ip || 'local';
      const check = isRateLimited(ip);
      if (check.limited) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
        res.status(429).json({
          detail: 'Terlalu banyak permintaan dalam waktu singkat. Coba lagi beberapa detik lagi.',
        });
        return;
      }
    }
    next();
  });

  app.get('/api/health', async (req, res) => {
    await dispatchBackend(req, res, {action: 'health'}, '/api/health');
  });

  app.get('/api/categories', async (req, res) => {
    await dispatchBackend(req, res, {action: 'categories'}, '/api/categories');
  });

  app.get('/api/symptoms', async (req, res) => {
    const categoryId =
      typeof req.query.category_id === 'string' ? req.query.category_id : undefined;
    const qs = categoryId ? `?category_id=${encodeURIComponent(categoryId)}` : '';
    await dispatchBackend(
      req,
      res,
      {action: 'symptoms', category_id: categoryId ?? null},
      `/api/symptoms${qs}`,
    );
  });

  app.get('/api/rules/overview', async (req, res) => {
    await dispatchBackend(req, res, {action: 'rules_overview'}, '/api/rules/overview');
  });

  app.post('/api/diagnose', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'diagnose',
        category_id: body.category_id ?? null,
        symptom_ids: body.symptom_ids ?? [],
        save_history: body.save_history ?? true,
      },
      '/api/diagnose',
    );
  });

  app.post('/api/diagnose/telemetry', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'diagnose_telemetry',
        consent_granted: body.consent_granted === true,
        save_history: body.save_history ?? true,
        telemetry: body.telemetry ?? null,
      },
      '/api/diagnose/telemetry',
    );
  });

  app.get('/api/agent/releases', async (req, res) => {
    const refresh = req.query.refresh === 'true' || req.query.refresh === '1';
    const qs = refresh ? '?refresh=true' : '';
    await dispatchBackend(
      req,
      res,
      {
        action: 'agent_releases',
        refresh,
      },
      `/api/agent/releases${qs}`,
    );
  });

  app.get('/api/tools', async (req, res) => {
    const osFamily = typeof req.query.os_family === 'string' ? req.query.os_family : undefined;
    const qs = osFamily ? `?os_family=${encodeURIComponent(osFamily)}` : '';
    await dispatchBackend(
      req,
      res,
      {action: 'tools', os_family: osFamily ?? null},
      `/api/tools${qs}`,
    );
  });

  app.get('/api/history', async (req, res) => {
    const limitRaw = typeof req.query.limit === 'string' ? req.query.limit : '30';
    await dispatchBackend(
      req,
      res,
      {action: 'history_list', limit: limitRaw},
      `/api/history?limit=${encodeURIComponent(limitRaw)}`,
    );
  });

  app.get('/api/history/:id', async (req, res) => {
    const recordId = req.params.id;
    await dispatchBackend(
      req,
      res,
      {action: 'history_detail', record_id: recordId},
      `/api/history/${encodeURIComponent(recordId)}`,
    );
  });

  app.delete('/api/history/:id', async (req, res) => {
    const recordId = req.params.id;
    await dispatchBackend(
      req,
      res,
      {action: 'history_delete', record_id: recordId},
      `/api/history/${encodeURIComponent(recordId)}`,
    );
  });

  // --- Cloud Sync & Auth API (/api/v1/*) ---

  app.post('/api/v1/auth/register', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_auth_register',
        email: body.email ?? '',
        password: body.password ?? '',
        display_name: body.display_name ?? '',
      },
      '/api/v1/auth/register',
    );
  });

  app.post('/api/v1/auth/login', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_auth_login',
        email: body.email ?? '',
        password: body.password ?? '',
      },
      '/api/v1/auth/login',
    );
  });

  app.post('/api/v1/auth/logout', async (req, res) => {
    await dispatchBackend(
      req,
      res,
      {action: 'cloud_auth_logout', auth_header: req.headers.authorization ?? null},
      '/api/v1/auth/logout',
    );
  });

  app.get('/api/v1/auth/me', async (req, res) => {
    await dispatchBackend(
      req,
      res,
      {action: 'cloud_auth_me', auth_header: req.headers.authorization ?? null},
      '/api/v1/auth/me',
    );
  });

  app.post('/api/v1/devices/pairing-code', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_devices_pairing_code',
        auth_header: req.headers.authorization ?? null,
        device_label: body.device_label ?? null,
      },
      '/api/v1/devices/pairing-code',
    );
  });

  app.post('/api/v1/auth/device/pair', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_devices_pair',
        ...body,
      },
      '/api/v1/auth/device/pair',
    );
  });

  app.post('/api/v1/devices/register', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_devices_register',
        auth_header: req.headers.authorization ?? null,
        ...body,
      },
      '/api/v1/devices/register',
    );
  });

  app.get('/api/v1/devices', async (req, res) => {
    await dispatchBackend(
      req,
      res,
      {action: 'cloud_devices_list', auth_header: req.headers.authorization ?? null},
      '/api/v1/devices',
    );
  });

  app.post('/api/v1/devices/disconnect', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_devices_disconnect',
        auth_header: req.headers.authorization ?? null,
        device_id: body.device_id ?? null,
      },
      '/api/v1/devices/disconnect',
    );
  });

  app.post('/api/v1/diagnoses', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const idem = req.headers['x-idempotency-key'];
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_diagnoses_create',
        auth_header: req.headers.authorization ?? null,
        idempotency_key: typeof idem === 'string' ? idem : null,
        body,
      },
      '/api/v1/diagnoses',
    );
  });

  app.get('/api/v1/diagnoses', async (req, res) => {
    const deviceId = typeof req.query.device_id === 'string' ? req.query.device_id : undefined;
    const limitRaw = typeof req.query.limit === 'string' ? req.query.limit : '30';
    const qsParams = new URLSearchParams({limit: limitRaw});
    if (deviceId) qsParams.set('device_id', deviceId);
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_diagnoses_list',
        auth_header: req.headers.authorization ?? null,
        device_id: deviceId ?? null,
        limit: limitRaw,
      },
      `/api/v1/diagnoses?${qsParams.toString()}`,
    );
  });

  app.get('/api/v1/diagnoses/:id', async (req, res) => {
    const diagnosisId = req.params.id;
    await dispatchBackend(
      req,
      res,
      {
        action: 'cloud_diagnoses_detail',
        auth_header: req.headers.authorization ?? null,
        diagnosis_id: diagnosisId,
      },
      `/api/v1/diagnoses/${encodeURIComponent(diagnosisId)}`,
    );
  });

  app.get('/api/v1/sync/status', async (req, res) => {
    await dispatchBackend(
      req,
      res,
      {action: 'cloud_sync_status', auth_header: req.headers.authorization ?? null},
      '/api/v1/sync/status',
    );
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      '/assets',
      express.static(path.join(distDir, 'assets'), {
        immutable: true,
        maxAge: '30d',
      }),
    );
    app.use(express.static(distDir, {maxAge: '1h'}));
    app.get('/{*splat}', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output tidak ditemukan.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`FixIt server running on http://localhost:${PORT}`);
  });
}

createApp();
