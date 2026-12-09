import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentClientError,
  checkAgentHealth,
  disconnectAgentSession,
  fetchAgentTelemetry,
  pairWithAgent,
  subscribeAgentTelemetryStream,
  triggerAgentScan,
} from './agentClient.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
}

test('health check success calls /api/v1/health and validates response', async () => {
  const originalFetch = globalThis.fetch;
  let calledUrl = '';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calledUrl = String(input);
    return jsonResponse({
      status: 'ready',
      agent_name: 'FixIt Diagnostic Agent',
      agent_version: '1.1.0',
      os_family: 'windows',
      paired: false,
      requires_pairing: true,
      read_only: true,
    });
  }) as typeof fetch;

  try {
    const health = await checkAgentHealth('http://127.0.0.1:47200');
    assert.equal(calledUrl, 'http://127.0.0.1:47200/api/v1/health');
    assert.equal(health.status, 'ready');
    assert.equal(health.paired, false);
    assert.equal(health.requires_pairing, true);
    assert.equal(health.agent_version, '1.1.0');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('health check rejects malformed non-agent payloads', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse({hello: 'world'})) as typeof fetch;

  try {
    await assert.rejects(
      () => checkAgentHealth(),
      (err: unknown) =>
        err instanceof AgentClientError && err.reason === 'invalid_response' && err.status === 502,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('connection timeout maps to AgentClientError timeout', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => checkAgentHealth(),
      (err: unknown) =>
        err instanceof AgentClientError && err.reason === 'timeout' && err.status === 408,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CORS rejection on health endpoint maps to cors_rejected', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    jsonResponse(
      {detail: 'Origin tidak diizinkan mengakses FixIt Diagnostic Agent.'},
      403,
    )) as typeof fetch;

  try {
    await assert.rejects(
      () => checkAgentHealth(),
      (err: unknown) =>
        err instanceof AgentClientError && err.reason === 'cors_rejected' && err.status === 403,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('browser denied local-network-access permission maps to permission_denied', async () => {
  const originalFetch = globalThis.fetch;
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      permissions: {
        query: async () => ({state: 'denied'}),
      },
    },
  });
  globalThis.fetch = (async () => {
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => checkAgentHealth(),
      (err: unknown) => err instanceof AgentClientError && err.reason === 'permission_denied',
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc);
    }
  }
});

test('HTTPS loopback requests attach targetAddressSpace loopback and report unreachable on network failure', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let capturedInit: Record<string, unknown> | undefined;

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: {protocol: 'https:', origin: 'https://fixit-ten-orcin.vercel.app'},
    },
  });
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    capturedInit = init as Record<string, unknown>;
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => checkAgentHealth(),
      (err: unknown) => err instanceof AgentClientError && err.reason === 'unreachable',
    );
    assert.equal(capturedInit?.targetAddressSpace, 'loopback');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as {window?: unknown}).window;
    }
  }
});

test('pairing success, invalid pairing code, telemetry token auth, scan, and disconnect', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{url: string; method: string; auth?: string; body?: string}> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({url, method, auth: headers.Authorization, body});

    if (url.endsWith('/api/v1/pair')) {
      const parsed = JSON.parse(body ?? '{}') as {
        pairing_code?: string;
        consent_granted?: boolean;
      };
      if (parsed.pairing_code === 'WRONG1') {
        return jsonResponse({detail: 'Kode pairing tidak cocok dengan kode pada Agent.'}, 403);
      }
      if (parsed.pairing_code === 'GOOD47' && parsed.consent_granted === true) {
        return jsonResponse({
          connected: true,
          message: 'Agent berhasil terhubung dengan persetujuan pengguna.',
          session_token: 'tok_secret_session_123',
          agent_version: '1.1.0',
          os_family: 'windows',
        });
      }
      return jsonResponse({detail: 'Consent wajib'}, 400);
    }

    if (url.endsWith('/api/v1/telemetry')) {
      if (headers.Authorization !== 'Bearer tok_secret_session_123') {
        return jsonResponse({detail: 'Token tidak valid.'}, 401);
      }
      return jsonResponse({
        collected_at: '2026-12-09T07:00:00Z',
        agent_version: '1.1.0',
        cpu: {status: 'normal', utilization_percent: 25},
        ram: {status: 'normal', utilization_percent: 40},
        storage: {status: 'normal', mount_point: 'C:\\', utilization_percent: 50},
        gpu: {status: 'unsupported'},
        battery: {present: false, status: 'unsupported', health_status: 'unsupported'},
        network: {connected: true, status: 'normal'},
        system: {
          os_family: 'windows',
          os_name: 'Windows 11',
          os_version: '10.0.22631',
          hostname: 'FIXIT-WIN',
          architecture: 'AMD64',
          uptime_seconds: 1200,
        },
      });
    }

    if (url.endsWith('/api/v1/scan')) {
      return jsonResponse({
        consent_granted: true,
        snapshot: {collected_at: '2026-12-09T07:00:01Z', agent_version: '1.1.0'},
      });
    }

    if (url.endsWith('/api/v1/disconnect')) {
      return jsonResponse({connected: false, message: 'Sesi Agent diputus.'});
    }

    return jsonResponse({detail: 'Not found'}, 404);
  }) as typeof fetch;

  try {
    // 1. Invalid pairing code -> pairing_failed
    await assert.rejects(
      () => pairWithAgent({pairingCode: 'WRONG1', consentGranted: true}),
      (err: unknown) =>
        err instanceof AgentClientError && err.reason === 'pairing_failed' && err.status === 403,
    );

    // 2. Valid pairing -> session token
    const paired = await pairWithAgent({pairingCode: 'GOOD47', consentGranted: true});
    assert.equal(paired.connected, true);
    assert.equal(paired.session_token, 'tok_secret_session_123');

    // 3. Unauthorized token -> unauthorized (401)
    await assert.rejects(
      () => fetchAgentTelemetry('expired_token'),
      (err: unknown) =>
        err instanceof AgentClientError && err.reason === 'unauthorized' && err.status === 401,
    );

    // 4. Valid telemetry retrieval
    const snap = await fetchAgentTelemetry(paired.session_token);
    assert.equal(snap.system.hostname, 'FIXIT-WIN');

    // 5. Scan and disconnect
    const scan = await triggerAgentScan(paired.session_token);
    assert.equal(scan.consent_granted, true);
    await disconnectAgentSession(paired.session_token);
    assert.equal(requests.at(-1)?.url, 'http://127.0.0.1:47200/api/v1/disconnect');
    assert.equal(requests.at(-1)?.auth, 'Bearer tok_secret_session_123');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('telemetry stream falls back to fetch polling when EventSource is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  let received = false;

  globalThis.fetch = (async () =>
    jsonResponse({
      collected_at: '2026-12-09T07:00:02Z',
      agent_version: '1.1.0',
      cpu: {status: 'normal', utilization_percent: 12},
      ram: {status: 'normal', utilization_percent: 33},
      storage: {status: 'normal', mount_point: 'C:\\', utilization_percent: 41},
      gpu: {status: 'unsupported'},
      battery: {present: false, status: 'unsupported', health_status: 'unsupported'},
      network: {connected: true, status: 'normal'},
      system: {
        os_family: 'windows',
        os_name: 'Windows 11',
        os_version: '10.0.22631',
        hostname: 'FIXIT-WIN',
        architecture: 'AMD64',
        uptime_seconds: 1200,
      },
    })) as typeof fetch;

  try {
    const unsubscribe = subscribeAgentTelemetryStream({
      sessionToken: 'tok_poll',
      onTelemetry: (snap) => {
        if (snap.system.hostname === 'FIXIT-WIN') {
          received = true;
        }
      },
      onError: () => {
        assert.fail('Should not fail when fetch polling succeeds');
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    unsubscribe();
    assert.equal(received, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
