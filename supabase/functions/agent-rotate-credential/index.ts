import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateDeviceToken, sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {getServiceClient, verifyDeviceCredential} from '../_shared/supabase.ts';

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
    return jsonError(500, 'Konfigurasi server rotasi kredensial belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`agent_rotate:${device.id}`, 6, 300_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak permintaan rotasi kredensial. Coba lagi nanti.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const nowIso = new Date().toISOString();
  const nextVersion = Math.max(1, device.credential_version) + 1;
  const newToken = generateDeviceToken();
  const newHash = await sha256Hex(newToken, true);

  const {error: insertErr} = await serviceClient.from('device_credentials').insert({
    device_id: device.id,
    credential_hash: newHash,
    credential_version: nextVersion,
  });

  if (insertErr) {
    return jsonError(500, 'Gagal menerbitkan kredensial perangkat baru.', corsHeaders);
  }

  await serviceClient
    .from('device_credentials')
    .update({revoked_at: nowIso, rotated_at: nowIso})
    .eq('id', device.credential_id)
    .is('revoked_at', null);

  await serviceClient
    .from('devices')
    .update({last_seen_at: nowIso})
    .eq('id', device.id);

  return jsonResponse(
    {
      device_id: device.id,
      device_token: newToken,
      credential_version: nextVersion,
      rotated_at: nowIso,
    },
    200,
    corsHeaders,
  );
});
