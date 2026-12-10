import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {getServiceClient, verifyDeviceToken, verifyUserJwt} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST.', corsHeaders);
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server sinkronisasi belum lengkap.', corsHeaders);
  }

  const authedDevice = await verifyDeviceToken(req, serviceClient);
  const authedUser = authedDevice ? null : await verifyUserJwt(req, serviceClient);

  if (!authedDevice && !authedUser) {
    return jsonError(401, 'Autentikasi perangkat atau akun pengguna diperlukan.', corsHeaders);
  }

  let targetDeviceId = cleanText(body.device_id, 64, '');
  if (authedDevice) {
    if (targetDeviceId && targetDeviceId !== authedDevice.id) {
      return jsonError(403, 'Perangkat tidak berwenang memperbarui perangkat lain.', corsHeaders);
    }
    targetDeviceId = authedDevice.id;
  }

  if (!isValidUuid(targetDeviceId)) {
    return jsonError(422, 'Format device_id tidak valid.', corsHeaders);
  }

  const updates: Record<string, string> = {
    last_seen_at: new Date().toISOString(),
  };

  if (typeof body.device_name === 'string' && body.device_name.trim()) {
    updates.device_name = cleanText(body.device_name, 120);
  }
  if (typeof body.operating_system === 'string' || typeof body.os_name === 'string') {
    const osName = cleanText(body.operating_system ?? body.os_name, 120);
    if (osName) updates.operating_system = osName;
  }
  if (typeof body.os_family === 'string' && body.os_family.trim()) {
    updates.os_family = cleanText(body.os_family, 32).toLowerCase();
  }
  if (typeof body.os_version === 'string') {
    updates.os_version = cleanText(body.os_version, 80);
  }
  if (typeof body.architecture === 'string' && body.architecture.trim()) {
    updates.architecture = cleanText(body.architecture, 32);
  }
  if (typeof body.hostname === 'string' && body.hostname.trim()) {
    updates.hostname = cleanText(body.hostname, 120);
  }
  if (typeof body.agent_version === 'string' && body.agent_version.trim()) {
    updates.agent_version = cleanText(body.agent_version, 32);
  }

  const ownerUserId = authedDevice ? authedDevice.user_id : authedUser!.id;
  const {data: updatedDevice, error} = await serviceClient
    .from('devices')
    .update(updates)
    .eq('id', targetDeviceId)
    .eq('user_id', ownerUserId)
    .select(
      'id, user_id, device_name, operating_system, os_family, os_version, architecture, hostname, agent_version, device_status, last_seen_at, last_sync_at, revoked_at, created_at',
    )
    .maybeSingle();

  if (error || !updatedDevice) {
    return jsonError(404, 'Perangkat tidak ditemukan atau tidak dimiliki akun ini.', corsHeaders);
  }

  return jsonResponse({device: updatedDevice}, 200, corsHeaders);
});
