import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generatePairingCode, sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {getServiceClient, verifyUserJwt} from '../_shared/supabase.ts';
import {cleanText, readJsonBody} from '../_shared/validation.ts';

const PAIRING_TTL_SECONDS = 600;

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

  const user = await verifyUserJwt(req, serviceClient);
  if (!user) {
    return jsonError(
      401,
      'Autentikasi akun Supabase diperlukan untuk membuat kode pairing.',
      corsHeaders,
    );
  }

  const userRate = checkRateLimit(`pair_create:${user.id}`, 20, 60_000);
  if (userRate.limited) {
    return jsonResponse(
      {detail: 'Terlalu sering membuat kode pairing. Tunggu beberapa detik.'},
      429,
      {...corsHeaders, 'Retry-After': String(userRate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }

  const deviceLabel = cleanText(parsedBody.data.device_label, 100, '') || null;
  const pairingCode = generatePairingCode(8);
  const pairingCodeHash = await sha256Hex(pairingCode, true);
  const expiresAt = new Date(Date.now() + PAIRING_TTL_SECONDS * 1000).toISOString();

  const {error: insertError} = await serviceClient.from('device_pairings').insert({
    user_id: user.id,
    device_label: deviceLabel,
    pairing_code_hash: pairingCodeHash,
    expires_at: expiresAt,
  });

  if (insertError) {
    return jsonError(500, 'Gagal menyimpan kode pairing ke server cloud.', corsHeaders);
  }

  return jsonResponse(
    {
      pairing_code: pairingCode,
      expires_at: expiresAt,
      expires_in_seconds: PAIRING_TTL_SECONDS,
      device_label: deviceLabel,
    },
    200,
    corsHeaders,
  );
});
