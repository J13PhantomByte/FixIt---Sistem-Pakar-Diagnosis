import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {getServiceClient, verifyDeviceCredential, verifyUserJwt} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST.', corsHeaders);
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server sinkronisasi belum lengkap.', corsHeaders);
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;
  const nowIso = new Date().toISOString();

  // Case A: Agent calls on exit (offline) or explicit --disconnect-cloud (revoke=true)
  const device = await verifyDeviceCredential(req, serviceClient);
  if (device) {
    const requestedId = cleanText(body.device_id, 64, device.id);
    if (requestedId !== device.id) {
      return jsonError(403, 'Perangkat hanya dapat memutus kredensial miliknya sendiri.', corsHeaders);
    }

    const shouldRevoke = body.revoke === true;
    if (shouldRevoke) {
      await serviceClient
        .from('devices')
        .update({
          device_status: 'revoked',
          is_online: false,
          revoked_at: nowIso,
          last_seen_at: nowIso,
        })
        .eq('id', device.id);

      await serviceClient
        .from('device_credentials')
        .update({revoked_at: nowIso})
        .eq('device_id', device.id)
        .is('revoked_at', null);

      await serviceClient
        .from('diagnosis_jobs')
        .update({status: 'cancelled', completed_at: nowIso, updated_at: nowIso})
        .eq('device_id', device.id)
        .in('status', ['pending', 'claimed']);

      await serviceClient
        .from('guest_device_sessions')
        .update({revoked_at: nowIso})
        .eq('device_id', device.id)
        .is('revoked_at', null);

      await serviceClient
        .from('device_claim_tokens')
        .update({used_at: nowIso})
        .eq('device_id', device.id)
        .is('used_at', null);

      return jsonResponse(
        {disconnected: true, revoked: true, is_online: false, device_id: device.id},
        200,
        corsHeaders,
      );
    }

    await serviceClient
      .from('devices')
      .update({
        device_status: 'offline',
        is_online: false,
        last_seen_at: nowIso,
      })
      .eq('id', device.id);

    return jsonResponse(
      {disconnected: true, revoked: false, is_online: false, device_id: device.id},
      200,
      corsHeaders,
    );
  }

  // Case B: Authenticated web owner revokes & unpairs a device
  const user = await verifyUserJwt(req, serviceClient);
  if (!user) {
    return jsonError(401, 'Autentikasi pengguna atau perangkat diperlukan.', corsHeaders);
  }

  const deviceId = cleanText(body.device_id, 64, '');
  if (!isValidUuid(deviceId)) {
    return jsonError(422, 'device_id wajib berupa UUID yang valid.', corsHeaders);
  }

  const {data: targetDevice, error: lookupError} = await serviceClient
    .from('devices')
    .select('id, user_id')
    .eq('id', deviceId)
    .eq('user_id', user.id)
    .maybeSingle();

  if (lookupError || !targetDevice) {
    return jsonError(404, 'Perangkat tidak ditemukan atau tidak dimiliki akun ini.', corsHeaders);
  }

  const {error: revokeErr} = await serviceClient
    .from('devices')
    .update({
      device_status: 'revoked',
      is_online: false,
      revoked_at: nowIso,
    })
    .eq('id', deviceId)
    .eq('user_id', user.id);

  if (revokeErr) {
    return jsonError(500, 'Gagal mencabut status perangkat di basis data.', corsHeaders);
  }

  await serviceClient
    .from('device_credentials')
    .update({revoked_at: nowIso})
    .eq('device_id', deviceId)
    .is('revoked_at', null);

  await serviceClient
    .from('diagnosis_jobs')
    .update({status: 'cancelled', completed_at: nowIso, updated_at: nowIso})
    .eq('device_id', deviceId)
    .in('status', ['pending', 'claimed']);

  await serviceClient
    .from('guest_device_sessions')
    .update({revoked_at: nowIso})
    .eq('device_id', deviceId)
    .is('revoked_at', null);

  await serviceClient
    .from('device_claim_tokens')
    .update({used_at: nowIso})
    .eq('device_id', deviceId)
    .is('used_at', null);

  return jsonResponse(
    {disconnected: true, revoked: true, is_online: false, device_id: deviceId},
    200,
    corsHeaders,
  );
});
