import type {RealtimeChannel, SupabaseClient} from '@supabase/supabase-js';
import {getSupabaseClient} from '../lib/supabase';

export type RealtimeMode = 'supabase_realtime' | 'polling';

export interface CloudUpdatesSubscriptionOptions {
  enabled: boolean;
  onUpdate: () => void;
  onModeChange?: (mode: RealtimeMode) => void;
  pollIntervalMs?: number;
  supabaseClient?: SupabaseClient | null;
  guestRealtimeTopic?: string | null;
}

/**
 * Berlangganan pembaruan diagnosis_jobs, diagnoses, dan status devices melalui Supabase Realtime
 * (postgres_changes untuk akun, atau broadcast topic terisolasi untuk sesi tamu) dengan fallback polling otomatis.
 */
export function subscribeCloudUpdates({
  enabled,
  onUpdate,
  onModeChange,
  pollIntervalMs = 5000,
  supabaseClient,
  guestRealtimeTopic,
}: CloudUpdatesSubscriptionOptions): () => void {
  if (!enabled) {
    return () => {};
  }

  let closed = false;
  let channel: RealtimeChannel | null = null;
  let pollTimer: number | null = null;

  const startPolling = (intervalMs = pollIntervalMs, notify = true) => {
    if (closed || pollTimer !== null) return;
    if (notify) onModeChange?.('polling');
    pollTimer = window.setInterval(() => {
      if (closed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      onUpdate();
    }, intervalMs);
  };

  const client = supabaseClient === undefined ? getSupabaseClient() : supabaseClient;
  if (!client || typeof client.channel !== 'function') {
    startPolling(pollIntervalMs, true);
    return () => {
      closed = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }

  try {
    const topic = guestRealtimeTopic?.trim() || '';
    if (topic) {
      channel = client
        .channel(topic)
        .on('broadcast', {event: 'device_updated'}, () => {
          if (!closed) onUpdate();
        })
        .on('broadcast', {event: 'job_created'}, () => {
          if (!closed) onUpdate();
        })
        .on('broadcast', {event: 'job_claimed'}, () => {
          if (!closed) onUpdate();
        })
        .on('broadcast', {event: 'job_updated'}, () => {
          if (!closed) onUpdate();
        })
        .on('broadcast', {event: 'diagnosis_synced'}, () => {
          if (!closed) onUpdate();
        });
    } else {
      channel = client
        .channel('fixit-cloud-dashboard')
        .on('postgres_changes', {event: '*', schema: 'public', table: 'diagnosis_jobs'}, () => {
          if (!closed) onUpdate();
        })
        .on('postgres_changes', {event: '*', schema: 'public', table: 'diagnoses'}, () => {
          if (!closed) onUpdate();
        })
        .on('postgres_changes', {event: '*', schema: 'public', table: 'devices'}, () => {
          if (!closed) onUpdate();
        });
    }

    channel.subscribe((status) => {
      if (closed) return;
      if (status === 'SUBSCRIBED') {
        onModeChange?.('supabase_realtime');
        if (pollTimer === null) {
          pollTimer = window.setInterval(() => {
            if (
              !closed &&
              (typeof document === 'undefined' || document.visibilityState !== 'hidden')
            ) {
              onUpdate();
            }
          }, 15000);
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        startPolling(pollIntervalMs, true);
      }
    });
  } catch {
    startPolling(pollIntervalMs, true);
  }

  return () => {
    closed = true;
    if (pollTimer !== null) window.clearInterval(pollTimer);
    if (channel) {
      void client.removeChannel(channel);
    }
  };
}
