import type {AgentHealthResponse, HardwareSnapshot} from '../types/fixit';

export const DEFAULT_AGENT_BASE_URL = 'http://127.0.0.1:47200';

export type AgentErrorReason =
  'timeout' | 'unreachable' | 'forbidden' | 'unauthorized' | 'rate_limited' | 'http_error';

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

async function requestAgentJson<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
  timeoutMs = 3000,
): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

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
          : `Layanan Agent mengembalikan status ${response.status}.`;
      const reason: AgentErrorReason =
        response.status === 403
          ? 'forbidden'
          : response.status === 401
            ? 'unauthorized'
            : response.status === 429
              ? 'rate_limited'
              : 'http_error';
      throw new AgentClientError(detail, response.status, reason);
    }

    return payload as T;
  } catch (err) {
    if (err instanceof AgentClientError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new AgentClientError(
        'Waktu koneksi ke FixIt Diagnostic Agent lokal habis.',
        408,
        'timeout',
      );
    }
    throw new AgentClientError(
      'FixIt Diagnostic Agent tidak terdeteksi berjalan di 127.0.0.1:47200.',
      0,
      'unreachable',
    );
  } finally {
    window.clearTimeout(timer);
  }
}

function normalizeHealthPayload(raw: Record<string, unknown>): AgentHealthResponse {
  const serviceName =
    typeof raw.service === 'string'
      ? raw.service
      : typeof raw.agent_name === 'string'
        ? raw.agent_name
        : 'FixIt Diagnostic Agent';
  const version =
    typeof raw.version === 'string'
      ? raw.version
      : typeof raw.agent_version === 'string'
        ? raw.agent_version
        : '1.0.0';
  const osFamily =
    raw.os_family === 'windows' || raw.os_family === 'macos' || raw.os_family === 'linux'
      ? raw.os_family
      : 'unknown';

  return {
    status: typeof raw.status === 'string' ? raw.status : 'ok',
    service: serviceName,
    version,
    agent_name: serviceName,
    agent_version: version,
    os_family: osFamily,
    paired: raw.paired === true,
    requires_pairing: raw.requires_pairing !== false,
    pairing_expires_in_seconds:
      typeof raw.pairing_expires_in_seconds === 'number'
        ? raw.pairing_expires_in_seconds
        : undefined,
    read_only: raw.read_only !== false,
  };
}

export async function checkAgentHealth(
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<AgentHealthResponse> {
  try {
    const raw = await requestAgentJson<Record<string, unknown>>(
      baseUrl,
      '/health',
      undefined,
      3000,
    );
    return normalizeHealthPayload(raw);
  } catch (err) {
    // Fallback kompatibilitas jika pengguna masih menjalankan versi biner Agent lama
    if (err instanceof AgentClientError && err.status === 404) {
      const legacy = await requestAgentJson<Record<string, unknown>>(
        baseUrl,
        '/api/v1/health',
        undefined,
        2500,
      );
      return normalizeHealthPayload(legacy);
    }
    throw err;
  }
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

export async function fetchAgentSystemInfo(
  sessionToken: string,
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<HardwareSnapshot> {
  return requestAgentJson<HardwareSnapshot>(
    baseUrl,
    '/system-info',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${sessionToken}`,
      },
    },
    3500,
  );
}

export async function fetchAgentTelemetry(
  sessionToken: string,
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<HardwareSnapshot> {
  try {
    return await fetchAgentSystemInfo(sessionToken, baseUrl);
  } catch (err) {
    if (err instanceof AgentClientError && err.status === 404) {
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
    throw err;
  }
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

export type AgentDiagnosticOperation =
  | 'system_snapshot'
  | 'cpu_memory_check'
  | 'storage_health_check'
  | 'network_connectivity_check'
  | 'battery_power_check';

export async function runAgentDiagnostics(
  sessionToken: string,
  operation: AgentDiagnosticOperation = 'system_snapshot',
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<{
  operation: string;
  status: string;
  read_only: boolean;
  summary: string;
  snapshot: HardwareSnapshot;
}> {
  try {
    return await requestAgentJson(
      baseUrl,
      '/diagnostics',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({operation}),
      },
      6000,
    );
  } catch (err) {
    if (err instanceof AgentClientError && err.status === 404) {
      const legacy = await triggerAgentScan(sessionToken, baseUrl);
      return {
        operation,
        status: 'completed',
        read_only: true,
        summary: 'Pemindaian telemetri selesai.',
        snapshot: legacy.snapshot,
      };
    }
    throw err;
  }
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
  onError: () => void;
}): () => void {
  const baseUrl = params.baseUrl ?? DEFAULT_AGENT_BASE_URL;
  const streamUrl = `${baseUrl}/api/v1/stream?token=${encodeURIComponent(params.sessionToken)}`;
  const eventSource = new EventSource(streamUrl);

  const handleTelemetry = (event: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(event.data) as HardwareSnapshot;
      params.onTelemetry(parsed);
    } catch {
      // Abaikan frame rusak tanpa menghentikan stream
    }
  };

  eventSource.addEventListener('telemetry', handleTelemetry as EventListener);
  eventSource.onerror = () => {
    params.onError();
  };

  return () => {
    eventSource.removeEventListener('telemetry', handleTelemetry as EventListener);
    eventSource.close();
  };
}
