import {createClient, type SupabaseClient} from 'jsr:@supabase/supabase-js@2';
import {sha256Hex} from './crypto.ts';

export interface AuthenticatedUser {
  id: string;
  email: string;
  display_name: string;
}

export interface AuthenticatedDevice {
  id: string;
  user_id: string | null;
  device_uuid: string | null;
  device_name: string;
  operating_system: string;
  os_family: string;
  os_version: string;
  architecture: string;
  hostname: string;
  processor_name: string | null;
  agent_version: string;
  device_status: string;
  claim_status: string;
  is_online: boolean;
  last_seen_at: string;
  last_sync_at: string | null;
  credential_id: string;
  credential_version: number;
}

export interface AuthenticatedGuestSession {
  session_id: string;
  device_id: string;
  realtime_topic: string;
  expires_at: string;
  device: {
    id: string;
    user_id: string | null;
    device_name: string;
    operating_system: string;
    os_family: string;
    os_version: string;
    architecture: string;
    hostname: string;
    processor_name: string | null;
    agent_version: string;
    device_status: string;
    claim_status: string;
    is_online: boolean;
    heartbeat_timeout_seconds: number;
    paired_at: string;
    claimed_at: string | null;
    last_seen_at: string;
    last_sync_at: string | null;
    latest_telemetry: Record<string, unknown> | null;
    latest_telemetry_at: string | null;
    revoked_at: string | null;
    created_at: string;
  };
}

export function getServiceClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!url || !serviceKey) {
    throw new Error('Missing server Supabase configuration.');
  }
  return createClient(url, serviceKey, {
    auth: {persistSession: false, autoRefreshToken: false},
  });
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization') ?? '';
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return null;
  }
  const token = parts[1].trim();
  return token.length > 0 ? token : null;
}

export function extractGuestSessionToken(req: Request): string | null {
  const guestHeader = (req.headers.get('x-guest-session') ?? '').trim();
  if (guestHeader.startsWith('fxt_guest_')) {
    return guestHeader;
  }
  const bearer = extractBearerToken(req);
  if (bearer && bearer.startsWith('fxt_guest_')) {
    return bearer;
  }
  return null;
}

export async function verifyUserJwt(
  req: Request,
  serviceClient: SupabaseClient,
): Promise<AuthenticatedUser | null> {
  const token = extractBearerToken(req);
  if (!token || token.startsWith('fxt_dev_') || token.startsWith('fxt_guest_')) {
    return null;
  }

  const {data, error} = await serviceClient.auth.getUser(token);
  if (error || !data?.user) {
    return null;
  }

  const user = data.user;
  const metaName =
    typeof user.user_metadata?.display_name === 'string'
      ? user.user_metadata.display_name.trim()
      : '';
  const fallbackName = (user.email ?? 'Pengguna FixIt').split('@')[0] || 'Pengguna FixIt';
  return {
    id: user.id,
    email: user.email ?? '',
    display_name: metaName || fallbackName,
  };
}

export async function verifyDeviceCredential(
  req: Request,
  serviceClient: SupabaseClient,
): Promise<AuthenticatedDevice | null> {
  const token = extractBearerToken(req);
  if (!token || !token.startsWith('fxt_dev_')) {
    return null;
  }

  const tokenHash = await sha256Hex(token, true);
  const {data: cred, error: credErr} = await serviceClient
    .from('device_credentials')
    .select('id, device_id, credential_version, expires_at, revoked_at')
    .eq('credential_hash', tokenHash)
    .is('revoked_at', null)
    .maybeSingle();

  if (credErr || !cred) {
    return null;
  }

  if (cred.expires_at && new Date(cred.expires_at).getTime() <= Date.now()) {
    return null;
  }

  const {data: device, error: devErr} = await serviceClient
    .from('devices')
    .select(
      'id, user_id, device_uuid, device_name, operating_system, os_family, os_version, architecture, hostname, processor_name, agent_version, device_status, claim_status, is_online, last_seen_at, last_sync_at, revoked_at',
    )
    .eq('id', cred.device_id)
    .is('revoked_at', null)
    .neq('device_status', 'revoked')
    .maybeSingle();

  if (devErr || !device) {
    return null;
  }

  return {
    ...(device as Omit<AuthenticatedDevice, 'credential_id' | 'credential_version'>),
    credential_id: cred.id,
    credential_version: Number(cred.credential_version ?? 1),
  };
}

export interface AuthenticatedGuestSessionAny {
  session_id: string;
  device_id: string | null;
  pending_scan_session_id: string | null;
  realtime_topic: string;
  expires_at: string;
  device: AuthenticatedGuestSession['device'] | null;
}

export async function verifyGuestSessionOptionalDevice(
  req: Request,
  serviceClient: SupabaseClient,
  tokenOverride?: string | null,
): Promise<AuthenticatedGuestSessionAny | null> {
  const token = (tokenOverride ?? extractGuestSessionToken(req) ?? '').trim();
  if (!token || !token.startsWith('fxt_guest_')) {
    return null;
  }

  const tokenHash = await sha256Hex(token, true);
  const {data: session, error: sessErr} = await serviceClient
    .from('guest_device_sessions')
    .select('id, device_id, pending_scan_session_id, realtime_topic, expires_at, revoked_at')
    .eq('session_token_hash', tokenHash)
    .is('revoked_at', null)
    .maybeSingle();

  if (sessErr || !session) {
    return null;
  }

  if (new Date(session.expires_at).getTime() <= Date.now()) {
    return null;
  }

  let deviceObj: AuthenticatedGuestSession['device'] | null = null;
  if (session.device_id) {
    const {data: device, error: devErr} = await serviceClient
      .from('devices')
      .select(
        'id, user_id, device_name, operating_system, os_family, os_version, architecture, hostname, processor_name, agent_version, device_status, claim_status, is_online, heartbeat_timeout_seconds, paired_at, claimed_at, last_seen_at, last_sync_at, latest_telemetry, latest_telemetry_at, revoked_at, created_at',
      )
      .eq('id', session.device_id)
      .is('revoked_at', null)
      .neq('device_status', 'revoked')
      .is('user_id', null)
      .maybeSingle();

    if (devErr || !device) {
      return null;
    }
    deviceObj = device as AuthenticatedGuestSession['device'];
  }

  return {
    session_id: session.id,
    device_id: session.device_id ?? null,
    pending_scan_session_id: session.pending_scan_session_id ?? null,
    realtime_topic: session.realtime_topic,
    expires_at: session.expires_at,
    device: deviceObj,
  };
}

export async function verifyGuestSession(
  req: Request,
  serviceClient: SupabaseClient,
  tokenOverride?: string | null,
): Promise<AuthenticatedGuestSession | null> {
  const resolved = await verifyGuestSessionOptionalDevice(req, serviceClient, tokenOverride);
  if (!resolved || !resolved.device_id || !resolved.device) {
    return null;
  }
  return {
    session_id: resolved.session_id,
    device_id: resolved.device_id,
    realtime_topic: resolved.realtime_topic,
    expires_at: resolved.expires_at,
    device: resolved.device,
  };
}

export async function notifyGuestDeviceSessions(
  serviceClient: SupabaseClient,
  deviceId: string,
  eventName = 'device_updated',
): Promise<void> {
  try {
    const nowIso = new Date().toISOString();
    const {data: sessions} = await serviceClient
      .from('guest_device_sessions')
      .select('realtime_topic')
      .eq('device_id', deviceId)
      .is('revoked_at', null)
      .gt('expires_at', nowIso)
      .limit(5);

    if (!sessions || sessions.length === 0) return;
    await Promise.all(
      sessions.map(async (s) => {
        if (!s.realtime_topic) return;
        const ch = serviceClient.channel(s.realtime_topic);
        await ch.httpSend(eventName, {device_id: deviceId, ts: nowIso});
      }),
    );
  } catch {
    // Non-fatal realtime broadcast nudge
  }
}

export async function notifyGuestSessionById(
  serviceClient: SupabaseClient,
  guestSessionId: string,
  eventName = 'job_updated',
  extraPayload: Record<string, unknown> = {},
): Promise<void> {
  try {
    const nowIso = new Date().toISOString();
    const {data: session} = await serviceClient
      .from('guest_device_sessions')
      .select('realtime_topic')
      .eq('id', guestSessionId)
      .is('revoked_at', null)
      .gt('expires_at', nowIso)
      .maybeSingle();

    if (!session?.realtime_topic) return;
    const ch = serviceClient.channel(session.realtime_topic);
    await ch.httpSend(eventName, {...extraPayload, ts: nowIso});
  } catch {
    // Non-fatal realtime broadcast nudge
  }
}

export const verifyDeviceToken = verifyDeviceCredential;
