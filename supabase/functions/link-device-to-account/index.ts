import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  verifyGuestSession,
  verifyUserJwt,
} from '../_shared/supabase.ts';
import {cleanText, readJsonBody} from '../_shared/validation.ts';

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
    return jsonError(500, 'Konfigurasi server penautan akun belum lengkap.', corsHeaders);
  }

  const user = await verifyUserJwt(req, serviceClient);
  if (!user) {
    return jsonError(401, 'Autentikasi pengguna FixIt diperlukan untuk menautkan perangkat.', corsHeaders);
  }

  const rate = checkRateLimit(`link_device:${user.id}`, 15, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak permintaan penautan perangkat.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;
  const nowIso = new Date().toISOString();

  let targetDeviceId = '';
  let targetDeviceName = '';
  let targetClaimedAt: string | null = null;

  const guestTokenArg = cleanText(body.guest_session_token, 160, '') || null;
  const guestSession = await verifyGuestSession(req, serviceClient, guestTokenArg);

  if (guestSession) {
    targetDeviceId = guestSession.device_id;
    targetDeviceName = guestSession.device.device_name;
    targetClaimedAt = guestSession.device.claimed_at;
  } else {
    const claimToken = cleanText(body.claim_token, 160, '');
    if (!claimToken.startsWith('fxt_claim_') || claimToken.length < 24) {
      return jsonError(
        401,
        'Sesi tamu atau token klaim perangkat yang valid diperlukan untuk menautkan perangkat ke akun.',
        corsHeaders,
      );
    }

    const tokenHash = await sha256Hex(claimToken, true);
    const {data: tokenRow} = await serviceClient
      .from('device_claim_tokens')
      .select('id, device_id')
      .eq('token_hash', tokenHash)
      .is('used_at', null)
      .gt('expires_at', nowIso)
      .maybeSingle();

    if (!tokenRow) {
      return jsonError(401, 'Token klaim perangkat tidak valid atau telah kedaluwarsa.', corsHeaders);
    }

    const {data: devRow} = await serviceClient
      .from('devices')
      .select('id, user_id, device_name, claimed_at, device_status, revoked_at')
      .eq('id', tokenRow.device_id)
      .is('revoked_at', null)
      .neq('device_status', 'revoked')
      .maybeSingle();

    if (!devRow) {
      return jsonError(404, 'Perangkat terkait tidak aktif atau telah dicabut.', corsHeaders);
    }
    if (devRow.user_id && devRow.user_id !== user.id) {
      return jsonError(403, 'Perangkat ini sudah dimiliki oleh akun FixIt lain.', corsHeaders);
    }

    await serviceClient
      .from('device_claim_tokens')
      .update({
        used_at: nowIso,
        claimed_mode: 'account_linked',
        claimed_by_user_id: user.id,
      })
      .eq('id', tokenRow.id)
      .is('used_at', null);

    targetDeviceId = devRow.id;
    targetDeviceName = devRow.device_name;
    targetClaimedAt = devRow.claimed_at;
  }

  // Atomically assign ownership only if unclaimed (or already owned by this exact user)
  const {data: linkedRows, error: linkErr} = await serviceClient
    .from('devices')
    .update({
      user_id: user.id,
      claim_status: 'account_linked',
      claimed_at: targetClaimedAt ?? nowIso,
    })
    .eq('id', targetDeviceId)
    .is('revoked_at', null)
    .neq('device_status', 'revoked')
    .or(`user_id.is.null,user_id.eq.${user.id}`)
    .select('id, device_name');

  if (linkErr || !linkedRows || linkedRows.length === 0) {
    return jsonError(
      409,
      'Perangkat sudah ditautkan ke akun lain atau tidak lagi tersedia.',
      corsHeaders,
    );
  }

  const {data: updatedDiagnoses} = await serviceClient
    .from('diagnoses')
    .update({user_id: user.id})
    .eq('device_id', targetDeviceId)
    .is('user_id', null)
    .select('id');

  await serviceClient
    .from('diagnosis_jobs')
    .update({user_id: user.id})
    .eq('device_id', targetDeviceId)
    .is('user_id', null);

  await serviceClient
    .from('guest_device_sessions')
    .update({revoked_at: nowIso})
    .eq('device_id', targetDeviceId)
    .is('revoked_at', null);

  return jsonResponse(
    {
      linked: true,
      device_id: targetDeviceId,
      device_name: targetDeviceName || linkedRows[0].device_name,
      claim_status: 'account_linked',
      migrated_diagnoses_count: Array.isArray(updatedDiagnoses) ? updatedDiagnoses.length : 0,
    },
    200,
    corsHeaders,
  );
});
