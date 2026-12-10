import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateDeviceToken, sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
import {getServiceClient} from '../_shared/supabase.ts';
import {cleanText, readJsonBody} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST.', corsHeaders);
  }

  const rate = checkRateLimit(clientRateKey(req, 'agent_pair'), 12, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak percobaan pairing. Coba lagi nanti.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;

  const rawPairingCode = cleanText(body.pairing_code, 32, '').toUpperCase();
  if (!rawPairingCode || rawPairingCode.length < 4) {
    return jsonError(422, 'Format kode pairing tidak valid.', corsHeaders);
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server pairing belum lengkap.', corsHeaders);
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

  // Atomically claim the single-use pairing code before issuing device credentials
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
  const processorName = cleanText(body.processor_name, 160, '') || null;
  const agentVersion = cleanText(body.agent_version, 32, '2.0.0');

  const deviceToken = generateDeviceToken();
  const credentialHash = await sha256Hex(deviceToken, true);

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
      processor_name: processorName,
      agent_version: agentVersion,
      device_status: 'active',
      is_online: true,
      paired_at: nowIso,
      last_seen_at: nowIso,
    })
    .select('id, user_id, device_name, operating_system, os_family, paired_at, created_at')
    .single();

  if (deviceInsertError || !createdDevice) {
    return jsonError(500, 'Gagal mendaftarkan perangkat baru di basis data cloud.', corsHeaders);
  }

  const {error: credErr} = await serviceClient.from('device_credentials').insert({
    device_id: createdDevice.id,
    credential_hash: credentialHash,
    credential_version: 1,
  });

  if (credErr) {
    await serviceClient.from('devices').delete().eq('id', createdDevice.id);
    return jsonError(500, 'Gagal menerbitkan kredensial perangkat di basis data cloud.', corsHeaders);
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
      paired_at: createdDevice.paired_at ?? createdDevice.created_at,
      poll_interval_seconds: 2.5,
      heartbeat_interval_seconds: 20,
    },
    200,
    corsHeaders,
  );
});
