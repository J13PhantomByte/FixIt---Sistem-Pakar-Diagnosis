import type {AgentHealthResponse, HardwareSnapshot} from '../types/fixit';

export const DEFAULT_AGENT_BASE_URL = 'http://127.0.0.1:47200';

export class AgentClientError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'AgentClientError';
    this.status = status;
  }
}

export function normalizeAgentBaseUrl(rawPort?: number): string {
  const port = rawPort && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 47200;
  return `http://127.0.0.1:${port}`;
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
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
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
      throw new AgentClientError(detail, response.status);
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
      );
    }
    throw new AgentClientError(
      'FixIt Diagnostic Agent tidak terdeteksi berjalan di 127.0.0.1:47200.',
      0,
    );
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkAgentHealth(
  baseUrl = DEFAULT_AGENT_BASE_URL,
): Promise<AgentHealthResponse> {
  return requestAgentJson<AgentHealthResponse>(baseUrl, '/api/v1/health', undefined, 2500);
}

export async function pairWithAgent(params: {
  baseUrl?: string;
  pairingCode: string;
  consentGranted: boolean;
}): Promise<{
  connected: boolean;
  message: string;
  session_token: string;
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
