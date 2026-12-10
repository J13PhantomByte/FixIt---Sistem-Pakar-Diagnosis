import {createClient, type SupabaseClient} from 'jsr:@supabase/supabase-js@2';
import {sha256Hex} from './crypto.ts';

export interface AuthenticatedUser {
  id: string;
  email: string;
  display_name: string;
}

export interface AuthenticatedDevice {
  id: string;
  user_id: string;
  device_name: string;
  operating_system: string;
  os_family: string;
  os_version: string;
  architecture: string;
  hostname: string;
  processor_name: string | null;
  agent_version: string;
  device_status: string;
  is_online: boolean;
  last_seen_at: string;
  last_sync_at: string | null;
  credential_id: string;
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

export async function verifyUserJwt(
  req: Request,
  serviceClient: SupabaseClient,
): Promise<AuthenticatedUser | null> {
  const token = extractBearerToken(req);
  if (!token || token.startsWith('fxt_dev_')) {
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
    .select('id, device_id, expires_at, revoked_at')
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
      'id, user_id, device_name, operating_system, os_family, os_version, architecture, hostname, processor_name, agent_version, device_status, is_online, last_seen_at, last_sync_at, revoked_at',
    )
    .eq('id', cred.device_id)
    .is('revoked_at', null)
    .neq('device_status', 'revoked')
    .maybeSingle();

  if (devErr || !device) {
    return null;
  }

  return {
    ...(device as Omit<AuthenticatedDevice, 'credential_id'>),
    credential_id: cred.id,
  };
}

export const verifyDeviceToken = verifyDeviceCredential;
