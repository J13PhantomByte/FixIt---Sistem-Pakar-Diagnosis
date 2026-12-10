import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateDeviceToken, generatePairingCode, sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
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

  // Mode 1: Agent CLI claims a single-use pairing code in exchange for a revocable device_token
  const rawPairingCode = cleanText(body.pairing_code, 32, '').toUpperCase();
  if (rawPairingCode && body.action !== 'create_code') {
    const rate = checkRateLimit(clientRateKey(req, 'pair_claim'), 12, 60_000);
    if (rate.limited) {
      return jsonResponse(
        {detail: 'Terlalu banyak percobaan pairing. Coba lagi nanti.'},
        429,
        {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
      );
    }

    if (rawPairingCode.length < 4) {
      return jsonError(422, 'Format kode pairing tidak valid.', corsHeaders);
    }

    const codeHash = await sha256Hex(rawPairingCode, true);
    const nowIso = new Date().toISOString();

    const {data: pairingRow, error: lookupError} = await serviceClient
      .from('device_pairings')
      .select('id, user_id, device_label, expires_at, used_at')
      .eq('pairing_code_hash', codeHash)
      .is('used_at', null)
      .gt('expires_at', nowIso)
      .maybeSingle();

    if (lookupError || !pairingRow) {
      return jsonError(
        401,
        'Kode pairing tidak valid, sudah digunakan, atau telah kedaluwarsa.',
        corsHeaders,
      );
    }

    // Atomically mark pairing code as used before creating the device token
    const {data: claimedRows, error: claimError} = await serviceClient
      .from('device_pairings')
      .update({used_at: nowIso})
      .eq('id', pairingRow.id)
      .is('used_at', null)
      .select('id');

    if (claimError || !claimedRows || claimedRows.length === 0) {
      return jsonError(
        401,
        'Kode pairing sudah digunakan sebelumnya. Buat kode baru di website FixIt.',
        corsHeaders,
      );
    }

    const hostname = cleanText(body.hostname, 120, 'unknown-host');
    const deviceName = cleanText(
      body.device_name ?? pairingRow.device_label ?? hostname,
      120,
      'FixIt Windows PC',
    );
    const osName = cleanText(body.os_name ?? body.operating_system, 120, 'Windows');
    const osFamily = cleanText(body.os_family, 32, 'windows').toLowerCase();
    const osVersion = cleanText(body.os_version, 80, '');
    const architecture = cleanText(body.architecture, 32, 'AMD64');
    const agentVersion = cleanText(body.agent_version, 32, '1.1.0');

    const deviceToken = generateDeviceToken();
    const deviceTokenHash = await sha256Hex(deviceToken, true);

    const {data: createdDevice, error: deviceInsertError} = await serviceClient
      .from('devices')
      .insert({
        user_id: pairingRow.user_id,
        device_name: deviceName,
        operating_system: osName,
        os_family: osFamily,
        os_version: osVersion,
        architecture,
        hostname,
        agent_version: agentVersion,
        device_status: 'active',
        device_token_hash: deviceTokenHash,
        last_seen_at: nowIso,
      })
      .select('id, user_id, device_name, operating_system, os_family, created_at')
      .single();

    if (deviceInsertError || !createdDevice) {
      return jsonError(500, 'Gagal mendaftarkan perangkat baru di basis data cloud.', corsHeaders);
    }

    await serviceClient
      .from('device_pairings')
      .update({device_id: createdDevice.id})
      .eq('id', pairingRow.id);

    return jsonResponse(
      {
        device_id: createdDevice.id,
        device_token: deviceToken,
        device_name: createdDevice.device_name,
        operating_system: createdDevice.operating_system,
        os_family: createdDevice.os_family,
        paired_at: createdDevice.created_at,
      },
      200,
      corsHeaders,
    );
  }

  // Mode 2: Authenticated Web User creates a short-lived single-use pairing code
  const user = await verifyUserJwt(req, serviceClient);
  if (!user) {
    return jsonError(401, 'Autentikasi akun Supabase diperlukan untuk membuat kode pairing.', corsHeaders);
  }

  const userRate = checkRateLimit(`pair_create:${user.id}`, 20, 60_000);
  if (userRate.limited) {
    return jsonResponse(
      {detail: 'Terlalu sering membuat kode pairing. Tunggu beberapa detik.'},
      429,
      {...corsHeaders, 'Retry-After': String(userRate.retryAfterSeconds)},
    );
  }

  const deviceLabel = cleanText(body.device_label, 100, '') || null;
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
