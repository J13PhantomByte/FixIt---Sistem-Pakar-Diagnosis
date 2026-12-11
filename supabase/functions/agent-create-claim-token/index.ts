import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateClaimToken, sha256Hex} from '../_shared/crypto.ts';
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
    return jsonError(500, 'Konfigurasi server claim token belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`agent_claim_tok:${device.id}`, 12, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak permintaan pembuatan token browser.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const claimToken = generateClaimToken();
  const tokenHash = await sha256Hex(claimToken, true);

  // Invalidate any previous unused claim tokens for this device
  await serviceClient
    .from('device_claim_tokens')
    .update({used_at: nowIso})
    .eq('device_id', device.id)
    .is('used_at', null);

  const {error: insertErr} = await serviceClient.from('device_claim_tokens').insert({
    device_id: device.id,
    token_hash: tokenHash,
    expires_at: expiresAt,
  });

  if (insertErr) {
    return jsonError(500, 'Gagal membuat token klaim browser sementara.', corsHeaders);
  }

  return jsonResponse(
    {
      device_id: device.id,
      claim_token: claimToken,
      expires_at: expiresAt,
      expires_in_seconds: 300,
      claim_status: device.claim_status,
    },
    200,
    corsHeaders,
  );
});
