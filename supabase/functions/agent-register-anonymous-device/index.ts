import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {generateClaimToken, generateDeviceToken, sha256Hex} from '../_shared/crypto.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
import {getServiceClient} from '../_shared/supabase.ts';
import {
  cleanText,
  isValidUuid,
  readJsonBody,
  sanitizeTelemetrySnapshot,
} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST.', corsHeaders);
  }

  const ipRate = checkRateLimit(clientRateKey(req, 'agent_anon_reg'), 10, 60_000);
  if (ipRate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak percobaan registrasi perangkat. Coba lagi sebentar lagi.'},
      429,
      {...corsHeaders, 'Retry-After': String(ipRate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;

  const rawUuid = cleanText(body.device_uuid, 64, '').toLowerCase();
  if (!isValidUuid(rawUuid)) {
    return jsonError(422, 'device_uuid wajib berupa UUID yang valid.', corsHeaders);
  }

  const uuidRate = checkRateLimit(`anon_reg_uuid:${rawUuid}`, 6, 60_000);
  if (uuidRate.limited) {
    return jsonResponse(
      {detail: 'Frekuensi registrasi untuk perangkat ini terlalu tinggi.'},
      429,
      {...corsHeaders, 'Retry-After': String(uuidRate.retryAfterSeconds)},
    );
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server registrasi perangkat belum lengkap.', corsHeaders);
  }

  // Prevent hijacking an active device UUID by replaying its UUID
  const {data: existingDevice, error: lookupError} = await serviceClient
    .from('devices')
    .select('id, device_status')
    .eq('device_uuid', rawUuid)
    .neq('device_status', 'revoked')
    .maybeSingle();

  if (lookupError) {
    return jsonResponse(
      {
        detail: 'Gagal memeriksa identitas perangkat di basis data cloud.',
        code: 'DB_DEVICE_LOOKUP_FAILED',
        pg_code: lookupError.code ?? null,
        stage: 'database',
      },
      500,
      corsHeaders,
    );
  }

  if (existingDevice) {
    return jsonError(
      409,
      'Perangkat dengan UUID ini sudah terdaftar dan aktif. Gunakan kredensial tersimpan pada perangkat atau putuskan perangkat terlebih dahulu.',
      corsHeaders,
    );
  }

  const hostname = cleanText(body.hostname, 120, 'unknown-host');
  const deviceName = cleanText(body.device_name ?? hostname, 120, 'FixIt Device');
  const osName = cleanText(body.os_name ?? body.operating_system, 120, 'Windows');
  const osFamily = cleanText(body.os_family, 32, 'windows').toLowerCase();
  const osVersion = cleanText(body.os_version, 80, '');
  const architecture = cleanText(body.architecture, 32, 'AMD64');
  const processorName = cleanText(body.processor_name, 160, '') || null;
  const agentVersion = cleanText(body.agent_version, 32, '2.0.0');
  const telemetrySnapshot = sanitizeTelemetrySnapshot(body.telemetry_snapshot);

  const nowIso = new Date().toISOString();
  const deviceToken = generateDeviceToken();
  const credentialHash = await sha256Hex(deviceToken, true);

  const {data: createdDevice, error: insertError} = await serviceClient
    .from('devices')
    .insert({
      user_id: null,
      device_uuid: rawUuid,
      device_name: deviceName,
      operating_system: osName,
      os_family: osFamily,
      os_version: osVersion,
      architecture,
      hostname,
      processor_name: processorName,
      agent_version: agentVersion,
      device_status: 'active',
      claim_status: 'unclaimed',
      is_online: true,
      paired_at: nowIso,
      last_seen_at: nowIso,
      latest_telemetry: telemetrySnapshot,
      latest_telemetry_at: telemetrySnapshot ? nowIso : null,
    })
    .select('id, device_uuid, device_name, operating_system, os_family, claim_status, paired_at, created_at')
    .single();

  if (insertError || !createdDevice) {
    if (insertError?.code === '23505') {
      return jsonError(
        409,
        'Perangkat dengan UUID ini sudah terdaftar secara bersamaan.',
        corsHeaders,
      );
    }
    return jsonResponse(
      {
        detail: 'Gagal mendaftarkan perangkat baru di basis data cloud.',
        code: 'DB_DEVICE_INSERT_FAILED',
        pg_code: insertError?.code ?? null,
        stage: 'database',
      },
      500,
      corsHeaders,
    );
  }

  const {error: credErr} = await serviceClient.from('device_credentials').insert({
    device_id: createdDevice.id,
    credential_hash: credentialHash,
    credential_version: 1,
  });

  if (credErr) {
    await serviceClient.from('devices').delete().eq('id', createdDevice.id);
    return jsonResponse(
      {
        detail: 'Gagal menerbitkan kredensial perangkat di basis data cloud.',
        code: 'DB_CREDENTIAL_INSERT_FAILED',
        pg_code: credErr.code ?? null,
        stage: 'database',
      },
      500,
      corsHeaders,
    );
  }

  let claimToken: string | null = null;
  let claimExpiresAt: string | null = null;

  if (body.issue_claim_token !== false) {
    const rawClaim = generateClaimToken();
    const claimHash = await sha256Hex(rawClaim, true);
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const {error: claimInsertErr} = await serviceClient.from('device_claim_tokens').insert({
      device_id: createdDevice.id,
      token_hash: claimHash,
      expires_at: expiresAt,
    });
    if (!claimInsertErr) {
      claimToken = rawClaim;
      claimExpiresAt = expiresAt;
    }
  }

  return jsonResponse(
    {
      device_id: createdDevice.id,
      device_uuid: createdDevice.device_uuid,
      device_token: deviceToken,
      credential_version: 1,
      device_name: createdDevice.device_name,
      operating_system: createdDevice.operating_system,
      os_family: createdDevice.os_family,
      claim_status: createdDevice.claim_status,
      claim_token: claimToken,
      claim_expires_at: claimExpiresAt,
      paired_at: createdDevice.paired_at ?? createdDevice.created_at,
      poll_interval_seconds: 2.5,
      heartbeat_interval_seconds: 20,
    },
    201,
    corsHeaders,
  );
});
