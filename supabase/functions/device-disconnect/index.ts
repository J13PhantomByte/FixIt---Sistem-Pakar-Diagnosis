import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateDeviceToken, sha256Hex} from '../_shared/crypto.ts';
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
    return jsonError(401, 'Autentikasi akun atau perangkat diperlukan.', corsHeaders);
  }

  let targetDeviceId = cleanText(body.device_id, 64, '');
  if (authedDevice) {
    if (targetDeviceId && targetDeviceId !== authedDevice.id) {
      return jsonError(403, 'Perangkat tidak dapat memutus perangkat lain.', corsHeaders);
    }
    targetDeviceId = authedDevice.id;
  }

  if (!isValidUuid(targetDeviceId)) {
    return jsonError(422, 'Format device_id tidak valid.', corsHeaders);
  }

  const ownerUserId = authedDevice ? authedDevice.user_id : authedUser!.id;
  const nowIso = new Date().toISOString();
  // Rotate device_token_hash on revocation so previously issued tokens can never authenticate again.
  const revokedTokenHash = await sha256Hex(`revoked:${generateDeviceToken()}`, true);

  const {data: revokedRows, error} = await serviceClient
    .from('devices')
    .update({
      device_status: 'revoked',
      revoked_at: nowIso,
      device_token_hash: revokedTokenHash,
    })
    .eq('id', targetDeviceId)
    .eq('user_id', ownerUserId)
    .eq('device_status', 'active')
    .select('id');

  if (error || !revokedRows || revokedRows.length === 0) {
    return jsonError(404, 'Perangkat aktif tidak ditemukan atau sudah diputus.', corsHeaders);
  }

  return jsonResponse(
    {
      disconnected: true,
      device_id: targetDeviceId,
      revoked_at: nowIso,
    },
    200,
    corsHeaders,
  );
});
