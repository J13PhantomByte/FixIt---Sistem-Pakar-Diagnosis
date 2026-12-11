import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateGuestSessionToken, generateRealtimeTopic, sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
import {getServiceClient, verifyUserJwt} from '../_shared/supabase.ts';
import {cleanText, readJsonBody} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST.', corsHeaders);
  }

  const rate = checkRateLimit(clientRateKey(req, 'claim_device'), 20, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak percobaan klaim perangkat. Coba lagi sebentar lagi.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }

  const claimToken = cleanText(parsedBody.data.claim_token, 160, '');
  if (!claimToken.startsWith('fxt_claim_') || claimToken.length < 24) {
    return jsonError(422, 'Format token klaim perangkat tidak valid.', corsHeaders);
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server klaim perangkat belum lengkap.', corsHeaders);
  }

  const tokenHash = await sha256Hex(claimToken, true);
  const nowIso = new Date().toISOString();

  const {data: tokenRow, error: lookupError} = await serviceClient
    .from('device_claim_tokens')
    .select('id, device_id, expires_at, used_at')
    .eq('token_hash', tokenHash)
    .is('used_at', null)
    .gt('expires_at', nowIso)
    .maybeSingle();

  if (lookupError || !tokenRow) {
    return jsonError(401, 'Token klaim perangkat tidak valid, sudah digunakan, atau telah kedaluwarsa.', corsHeaders);
  }

  const {data: device, error: devErr} = await serviceClient
    .from('devices')
    .select('id, user_id, device_name, operating_system, os_family, claim_status, claimed_at, device_status, revoked_at')
    .eq('id', tokenRow.device_id)
    .is('revoked_at', null)
    .neq('device_status', 'revoked')
    .maybeSingle();

  if (devErr || !device) {
    return jsonError(404, 'Perangkat terkait token klaim ini sudah tidak aktif atau telah dicabut.', corsHeaders);
  }

  const user = await verifyUserJwt(req, serviceClient);

  // Enforce ownership check BEFORE consuming the token when device is already linked
  if (user && device.user_id && device.user_id !== user.id) {
    return jsonError(403, 'Perangkat ini sudah terhubung dengan akun FixIt lain.', corsHeaders);
  }
  if (!user && device.user_id) {
    return jsonError(
      403,
      'Perangkat ini sudah terhubung dengan akun FixIt. Silakan masuk terlebih dahulu untuk mengaksesnya.',
      corsHeaders,
    );
  }

  // Atomically consume the single-use claim token
  const {data: consumedRows, error: consumeErr} = await serviceClient
    .from('device_claim_tokens')
    .update({used_at: nowIso})
    .eq('id', tokenRow.id)
    .is('used_at', null)
    .select('id');

  if (consumeErr || !consumedRows || consumedRows.length === 0) {
    return jsonError(401, 'Token klaim perangkat sudah digunakan sebelumnya.', corsHeaders);
  }

  if (user) {
    await serviceClient
      .from('devices')
      .update({
        user_id: user.id,
        claim_status: 'account_linked',
        claimed_at: device.claimed_at ?? nowIso,
      })
      .eq('id', device.id);

    await serviceClient
      .from('diagnoses')
      .update({user_id: user.id})
      .eq('device_id', device.id)
      .is('user_id', null);

    await serviceClient
      .from('diagnosis_jobs')
      .update({user_id: user.id})
      .eq('device_id', device.id)
      .is('user_id', null);

    await serviceClient
      .from('guest_device_sessions')
      .update({revoked_at: nowIso})
      .eq('device_id', device.id)
      .is('revoked_at', null);

    await serviceClient
      .from('device_claim_tokens')
      .update({claimed_mode: 'account_linked', claimed_by_user_id: user.id})
      .eq('id', tokenRow.id);

    return jsonResponse(
      {
        mode: 'account_linked',
        device_id: device.id,
        device_name: device.device_name,
        operating_system: device.operating_system,
        os_family: device.os_family,
        claim_status: 'account_linked',
      },
      200,
      corsHeaders,
    );
  }

  // Guest mode claim: issue isolated single-device guest session token
  const guestSessionToken = generateGuestSessionToken();
  const guestSessionHash = await sha256Hex(guestSessionToken, true);
  const realtimeTopic = generateRealtimeTopic();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  const {error: guestErr} = await serviceClient.from('guest_device_sessions').insert({
    device_id: device.id,
    session_token_hash: guestSessionHash,
    realtime_topic: realtimeTopic,
    expires_at: expiresAt,
    last_seen_at: nowIso,
  });

  if (guestErr) {
    return jsonError(500, 'Gagal membuat sesi tamu browser untuk perangkat ini.', corsHeaders);
  }

  const nextClaimStatus = device.claim_status === 'unclaimed' ? 'guest_claimed' : device.claim_status;
  await serviceClient
    .from('devices')
    .update({
      claim_status: nextClaimStatus,
      claimed_at: device.claimed_at ?? nowIso,
    })
    .eq('id', device.id);

  await serviceClient
    .from('device_claim_tokens')
    .update({claimed_mode: 'guest_claimed'})
    .eq('id', tokenRow.id);

  return jsonResponse(
    {
      mode: 'guest_claimed',
      device_id: device.id,
      device_name: device.device_name,
      operating_system: device.operating_system,
      os_family: device.os_family,
      claim_status: nextClaimStatus,
      guest_session_token: guestSessionToken,
      realtime_topic: realtimeTopic,
      expires_at: expiresAt,
    },
    200,
    corsHeaders,
  );
});
