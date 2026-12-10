export type RealtimeMode = 'supabase_realtime' | 'polling';

export interface CloudUpdatesSubscriptionOptions {
  enabled: boolean;
  onUpdate: () => void;
  onModeChange?: (mode: RealtimeMode) => void;
  pollIntervalMs?: number;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
}

function buildSupabaseRealtimeWsUrl(rawUrl: string, anonKey: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProtocol}//${parsed.host}/realtime/v1/websocket?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`;
  } catch {
    return null;
  }
}

/**
 * Berlangganan pembaruan diagnosis cloud secara otomatis.
 * Jika VITE_SUPABASE_URL dan VITE_SUPABASE_ANON_KEY dikonfigurasi (tanpa service-role key),
 * gunakan Supabase Realtime WebSocket untuk memicu pembaruan instan dengan fallback polling otomatis.
 */
export function subscribeCloudUpdates({
  enabled,
  onUpdate,
  onModeChange,
  pollIntervalMs = 5000,
  supabaseUrl = import.meta.env?.VITE_SUPABASE_URL,
  supabaseAnonKey = import.meta.env?.VITE_SUPABASE_ANON_KEY,
}: CloudUpdatesSubscriptionOptions): () => void {
  if (!enabled) {
    return () => {};
  }

  let closed = false;
  let ws: WebSocket | null = null;
  let heartbeatTimer: number | null = null;
  let pollTimer: number | null = null;

  const startPolling = (notifyMode = true) => {
    if (closed || pollTimer !== null) return;
    if (notifyMode) onModeChange?.('polling');
    pollTimer = window.setInterval(() => {
      if (closed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      onUpdate();
    }, pollIntervalMs);
  };

  const wsUrl =
    supabaseUrl && supabaseAnonKey && typeof WebSocket !== 'undefined'
      ? buildSupabaseRealtimeWsUrl(supabaseUrl, supabaseAnonKey)
      : null;

  if (!wsUrl) {
    startPolling(true);
    return () => {
      closed = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }

  try {
    ws = new WebSocket(wsUrl);
    let refCounter = 1;

    ws.onopen = () => {
      if (closed || !ws) return;
      onModeChange?.('supabase_realtime');
      ws.send(
        JSON.stringify({
          topic: 'realtime:public:diagnoses',
          event: 'phx_join',
          payload: {
            config: {
              broadcast: {self: false},
              presence: {key: ''},
              postgres_changes: [{event: '*', schema: 'public', table: 'diagnoses'}],
            },
          },
          ref: String(refCounter++),
        }),
      );
      heartbeatTimer = window.setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              topic: 'phoenix',
              event: 'heartbeat',
              payload: {},
              ref: String(refCounter++),
            }),
          );
        }
      }, 25000);
      // Lakukan polling berinterval lebih longgar sebagai jaring pengaman sinkronisasi
      pollTimer = window.setInterval(() => {
        if (!closed) onUpdate();
      }, 15000);
    };

    ws.onmessage = (event) => {
      if (closed || typeof event.data !== 'string') return;
      try {
        const msg = JSON.parse(event.data) as {event?: string};
        if (msg.event === 'postgres_changes') {
          onUpdate();
        }
      } catch {
        // Abaikan frame yang bukan JSON
      }
    };

    ws.onerror = () => {
      startPolling(true);
    };

    ws.onclose = () => {
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (!closed) {
        startPolling(true);
      }
    };
  } catch {
    startPolling(true);
  }

  return () => {
    closed = true;
    if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
    if (pollTimer !== null) window.clearInterval(pollTimer);
    if (ws) {
      try {
        ws.close();
      } catch {
        // Abaikan error saat menutup socket
      }
    }
  };
}
