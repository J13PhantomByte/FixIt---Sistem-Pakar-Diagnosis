import {createClient, type SupabaseClient} from '@supabase/supabase-js';

export interface SupabaseEnvConfig {
  url: string;
  publishableKey: string;
  configured: boolean;
}

function readEnv(key: string): string {
  const viteVal = (import.meta as unknown as {env?: Record<string, string | undefined>})?.env?.[
    key
  ];
  if (typeof viteVal === 'string' && viteVal.trim()) {
    return viteVal.trim();
  }
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const nodeVal = proc?.env?.[key];
  return typeof nodeVal === 'string' && nodeVal.trim() ? nodeVal.trim() : '';
}

export function getSupabaseConfig(): SupabaseEnvConfig {
  const rawUrl = readEnv('VITE_SUPABASE_URL').replace(/\/+$/, '');
  const publishableKey =
    readEnv('VITE_SUPABASE_PUBLISHABLE_KEY') || readEnv('VITE_SUPABASE_ANON_KEY');

  let validUrl = '';
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:') {
        validUrl = rawUrl;
      }
    } catch {
      validUrl = '';
    }
  }

  return {
    url: validUrl,
    publishableKey,
    configured: Boolean(validUrl && publishableKey),
  };
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseConfig().configured;
}

export function getEdgeFunctionsBaseUrl(overrideSupabaseUrl?: string): string {
  const base = (overrideSupabaseUrl ?? getSupabaseConfig().url).trim().replace(/\/+$/, '');
  if (!base) return '';
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'https:') return '';
  } catch {
    return '';
  }
  return base.endsWith('/functions/v1') ? base : `${base}/functions/v1`;
}

let cachedClient: SupabaseClient | null = null;
let cachedSignature = '';

export function getSupabaseClient(): SupabaseClient | null {
  const config = getSupabaseConfig();
  if (!config.configured) {
    return null;
  }
  const sig = `${config.url}|${config.publishableKey}`;
  if (!cachedClient || cachedSignature !== sig) {
    cachedClient = createClient(config.url, config.publishableKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
      },
    });
    cachedSignature = sig;
  }
  return cachedClient;
}
