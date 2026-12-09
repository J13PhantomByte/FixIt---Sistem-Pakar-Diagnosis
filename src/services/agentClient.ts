import type {AgentHealthResponse, HardwareSnapshot} from '../types/fixit';

export const DEFAULT_AGENT_BASE_URL = 'http://127.0.0.1:47200';

export type AgentErrorReason =
  | 'timeout'
  | 'not_running'
  | 'unreachable'
  | 'permission_denied'
  | 'cors_rejected'
  | 'pairing_failed'
  | 'unauthorized'
  | 'rate_limited'
  | 'invalid_response'
  | 'http_error';

type LoopbackRequestInit = RequestInit & {
  targetAddressSpace?: 'loopback' | 'local' | 'private' | 'public';
};

export class AgentClientError extends Error {
  status: number;
  reason: AgentErrorReason;
  constructor(message: string, status: number, reason: AgentErrorReason = 'http_error') {
    super(message);
    this.name = 'AgentClientError';
    this.status = status;
    this.reason = reason;
  }
}

export function normalizeAgentBaseUrl(rawPort?: number): string {
  const port = rawPort && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 47200;
  return `http://127.0.0.1:${port}`;
}

export async function queryLocalNetworkPermissionState(): Promise<
  'granted' | 'denied' | 'prompt' | 'unknown'
> {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
      return 'unknown';
    }
    const status = await navigator.permissions.query({
      name: 'local-network-access' as PermissionName,
    });
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

async function fetchWithLoopbackAddressSpace(url: string, init: RequestInit): Promise<Response> {
  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
  if (!isHttpsPage) {
    return fetch(url, init);
  }

  const loopbackInit: LoopbackRequestInit = {
    ...init,
    targetAddressSpace: 'loopback',
  };

  try {
    return await fetch(url, loopbackInit);
  } catch (err) {
    // Jika browser tertentu menolak properti targetAddressSpace secara langsung,
    // ulangi permintaan standar tanpa properti tersebut.
    if (err instanceof TypeError && err.message.toLowerCase().includes('targetaddressspace')) {
      return fetch(url, init);
    }
    throw err;
  }
}

function classifyHttpFailure(path: string, status: number, detail: string): AgentErrorReason {
  const lowered = detail.toLowerCase();
  if (status === 401) {
    return 'unauthorized';
  }
  if (status === 429) {
    return 'rate_limited';
  }
  if (status === 410) {
    return 'pairing_failed';
  }
  if (status === 403) {
    if (
      path === '/api/v1/pair' &&
      !lowered.includes('origin') &&
      !lowered.includes('cors') &&
      !lowered.includes('host')
    ) {
      return 'pairing_failed';
    }
    return 'cors_rejected';
  }
  return 'http_error';
}

async function requestAgentJson<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
  timeoutMs = 3000,
): Promise<T> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchWithLoopbackAddressSpace(`${baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...init?.headers,
      },
      signal: controller.signal,
    });

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const detail =
        payload &&
        typeof payload === 'object' &&
        'detail' in payload &&
        typeof (payload as {detail: unknown}).detail === 'string'
          ? (payload as {detail: string}).detail
          : `Layanan Agent mengembalikan status HTTP ${response.status}.`;
      const reason = classifyHttpFailure(path, response.status, detail);
      throw new AgentClientError(detail, response.status, reason);
    }

    return payload as T;
  } catch (err) {
    if (err instanceof AgentClientError) {
      throw err;
    }
    if (
      (typeof DOMException !== 'undefined' &&
        err instanceof DOMException &&
        err.name === 'AbortError') ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      throw new AgentClientError(
        'Waktu koneksi ke FixIt Diagnostic Agent lokal habis (timeout).',
        408,
        'timeout',
      );
    }

    const permState = await queryLocalNetworkPermissionState();
    if (permState === 'denied') {
      throw new AgentClientError(
        'Browser menolak izin akses jaringan lokal (Loopback) ke 127.0.0.1:47200. Izinkan akses Local Network pada pengaturan situs browser lalu muat ulang.',
        0,
        'permission_denied',
      );
    }

    const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
    if (isHttpsPage) {
      throw new AgentClientError(
        'Tidak dapat menjangkau FixIt Diagnostic Agent di 127.0.0.1:47200 dari halaman HTTPS. Pastikan Agent berjalan (versi terbaru yang mengizinkan origin website ini) dan izin jaringan lokal browser diizinkan.',
        0,
        'unreachable',
      );
    }

    throw new AgentClientError(
      'FixIt Diagnostic Agent tidak terdeteksi berjalan di 127.0.0.1:47200.',
      0,
      'not_running',
    );
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export function validateAndNormalizeHealthPayload(raw: unknown): AgentHealthResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AgentClientError(
      'Respons /api/v1/health tidak valid (bukan objek JSON).',
      502,
      'invalid_response',
    );
  }

  const record = raw as Record<string, unknown>;
  const statusVal = typeof record.status === 'string' ? record.status.toLowerCase() : '';
  if (statusVal !== 'ready' && statusVal !== 'ok') {
    throw new AgentClientError(
      'Respons /api/v1/health tidak menunjukkan status Agent yang siap.',
      502,
      'invalid_response',
    );
  }

  const serviceName =
    typeof record.agent_name === 'string' && record.agent_name.trim()
      ? record.agent_name.trim()
      : typeof record.service === 'string' && record.service.trim()
        ? record.service.trim()
        : null;
  if (!serviceName) {
    throw new AgentClientError(
      'Respons /api/v1/health tidak mencantumkan identitas FixIt Diagnostic Agent.',
      502,
      'invalid_response',
    );
  }

  const version =
    typeof record.agent_version === 'string' && record.agent_version.trim()
      ? record.agent_version.trim()
      : typeof record.version === 'string' && record.version.trim()
        ? record.version.trim()
        : '1.0.0';
  const osFamily =
    record.os_family === 'windows' || record.os_family === 'macos' || record.os_family === 'linux'
      ? record.os_family
      : 'unknown';

  return {
    status: statusVal,
    service: serviceName,
    version,
    agent_name: serviceName,
    agent_version: version,
    os_family: osFamily,
    paired: record.paired === true,
    requires_pairing: record.requires_pairing !== false,
    pairing_expires_in_seconds:
      typeof record.pairing_expires_in_seconds === 'number'
        ? record.pairing_expires_in_seconds
        : undefined,
    read_only: record.read_only !== false,
  };
}

export async function checkAgentHealth(
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<AgentHealthResponse> {
  const raw = await requestAgentJson<unknown>(baseUrl, '/api/v1/health', undefined, 3000);
  return validateAndNormalizeHealthPayload(raw);
}

export async function pairWithAgent(params: {
  baseUrl?: string;
  pairingCode: string;
  consentGranted: boolean;
}): Promise<{
  connected: boolean;
  message: string;
  session_token: string;
  expires_in_seconds?: number;
  agent_version: string;
  os_family: string;
}> {
  const baseUrl = params.baseUrl ?? DEFAULT_AGENT_BASE_URL;
  return requestAgentJson(
    baseUrl,
    '/api/v1/pair',
    {
      method: 'POST',
      body: JSON.stringify({
        pairing_code: params.pairingCode.trim(),
        consent_granted: params.consentGranted,
      }),
    },
    4000,
  );
}

export async function fetchAgentTelemetry(
  sessionToken: string,
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<HardwareSnapshot> {
  return requestAgentJson<HardwareSnapshot>(
    baseUrl,
    '/api/v1/telemetry',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${sessionToken}`,
      },
    },
    3500,
  );
}

export async function triggerAgentScan(
  sessionToken: string,
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<{consent_granted: boolean; snapshot: HardwareSnapshot}> {
  return requestAgentJson(
    baseUrl,
    '/api/v1/scan',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({}),
    },
    6000,
  );
}

export async function disconnectAgentSession(
  sessionToken: string,
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<void> {
  await requestAgentJson(
    baseUrl,
    '/api/v1/disconnect',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({}),
    },
    2500,
  );
}

export function subscribeAgentTelemetryStream(params: {
  sessionToken: string;
  baseUrl?: string;
  onTelemetry: (snapshot: HardwareSnapshot) => void;
  onError: (err?: AgentClientError) => void;
}): () => void {
  const baseUrl = params.baseUrl ?? DEFAULT_AGENT_BASE_URL;
  let closed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let eventSource: EventSource | null = null;
  let consecutivePollFailures = 0;

  const stopPolling = () => {
    if (pollTimer !== null) {
      globalThis.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const startPollingFallback = () => {
    if (closed || pollTimer !== null) {
      return;
    }
    const pollOnce = async () => {
      if (closed) return;
      try {
        const snap = await fetchAgentTelemetry(params.sessionToken, baseUrl);
        if (!closed) {
          consecutivePollFailures = 0;
          params.onTelemetry(snap);
        }
      } catch (err) {
        if (closed) return;
        consecutivePollFailures += 1;
        if (err instanceof AgentClientError && err.reason === 'unauthorized') {
          stopPolling();
          params.onError(err);
          return;
        }
        if (consecutivePollFailures >= 2) {
          params.onError(
            err instanceof AgentClientError
              ? err
              : new AgentClientError('Aliran telemetri terputus.', 0, 'unreachable'),
          );
        }
      }
    };

    void pollOnce();
    pollTimer = globalThis.setInterval(() => {
      void pollOnce();
    }, 2500);
  };

  if (typeof EventSource === 'undefined') {
    startPollingFallback();
    return () => {
      closed = true;
      stopPolling();
    };
  }

  const streamUrl = `${baseUrl}/api/v1/stream?token=${encodeURIComponent(params.sessionToken)}`;
  eventSource = new EventSource(streamUrl);

  const handleTelemetry = (event: MessageEvent<string>) => {
    if (closed) return;
    try {
      const parsed = JSON.parse(event.data) as HardwareSnapshot;
      consecutivePollFailures = 0;
      params.onTelemetry(parsed);
    } catch {
      // Abaikan frame rusak tanpa menghentikan stream
    }
  };

  eventSource.addEventListener('telemetry', handleTelemetry as EventListener);
  eventSource.onerror = () => {
    if (closed) return;
    // Pada browser HTTPS -> loopback, EventSource dapat terblokir PNA karena tidak mendukung
    // targetAddressSpace: 'loopback'. Tutup EventSource dan beralih mulus ke fetch polling.
    if (eventSource) {
      eventSource.removeEventListener('telemetry', handleTelemetry as EventListener);
      eventSource.close();
      eventSource = null;
    }
    startPollingFallback();
  };

  return () => {
    closed = true;
    stopPolling();
    if (eventSource) {
      eventSource.removeEventListener('telemetry', handleTelemetry as EventListener);
      eventSource.close();
      eventSource = null;
    }
  };
}
