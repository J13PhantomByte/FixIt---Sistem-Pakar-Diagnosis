import {
  buildCorsHeaders,
  getCorrelationId,
  handlePreflight,
  jsonError,
  jsonResponse,
  optionAError,
  optionASuccess,
} from '../_shared/cors.ts';
import {
  generateDeviceToken,
  generateGuestSessionToken,
  generateRealtimeTopic,
  sha256Hex,
} from '../_shared/crypto.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  notifyGuestSessionById,
  verifyUserJwt,
} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);
  const correlationId = getCorrelationId(req);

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
  const body = parsedBody.data;

  const claimToken = cleanText(body.claim_token, 160, '');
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
    .select(
      'id, device_id, expires_at, used_at, initiated_by, scan_session_id, issuer_user_id, guest_session_id',
    )
    .eq('token_hash', tokenHash)
    .is('used_at', null)
    .gt('expires_at', nowIso)
    .maybeSingle();

  if (lookupError || !tokenRow) {
    return jsonError(
      401,
      'Token klaim perangkat tidak valid, sudah digunakan, atau telah kedaluwarsa.',
      corsHeaders,
    );
  }

  // --------------------------------------------------------------------------
  // Mode B (Option A): Agent exchanges website-issued claim token (`fixit://claim?token=...`)
  // --------------------------------------------------------------------------
  if (body.device_uuid !== undefined) {
    if (tokenRow.initiated_by !== 'website') {
      return optionAError(
        422,
        'CLAIM_TOKEN_WRONG_DIRECTION',
        'Token klaim ini bukan berasal dari sesi scan website.',
        corsHeaders,
        correlationId,
      );
    }

    const deviceUuid = cleanText(body.device_uuid, 64, '');
    if (!isValidUuid(deviceUuid)) {
      return optionAError(
        422,
        'INVALID_DEVICE_UUID',
        'device_uuid wajib berupa UUID yang valid.',
        corsHeaders,
        correlationId,
      );
    }

    const rawInfo =
      body.device_info && typeof body.device_info === 'object' && !Array.isArray(body.device_info)
        ? (body.device_info as Record<string, unknown>)
        : {};
    const hostname = cleanText(rawInfo.hostname, 120, 'windows-pc');
    const osName = cleanText(rawInfo.os_name ?? rawInfo.operating_system, 120, 'Windows');
    const osFamily = cleanText(rawInfo.os_family, 32, 'windows').toLowerCase();
    const osVersion = cleanText(rawInfo.os_version, 120, '');
    const architecture = cleanText(rawInfo.architecture, 40, 'AMD64');
    const processorName = cleanText(rawInfo.processor_name, 200, '') || null;
    const agentVersion = cleanText(rawInfo.agent_version, 32, '2.0.0');
    const requestedDeviceName = cleanText(body.device_name, 120, '') || hostname;

    const {data: existingDevice} = await serviceClient
      .from('devices')
      .select('id, user_id, device_name, claim_status, claimed_at, device_status, revoked_at')
      .eq('device_uuid', deviceUuid)
      .is('revoked_at', null)
      .neq('device_status', 'revoked')
      .maybeSingle();

    if (
      existingDevice?.user_id &&
      tokenRow.issuer_user_id &&
      existingDevice.user_id !== tokenRow.issuer_user_id
    ) {
      return optionAError(
        403,
        'DEVICE_OWNERSHIP_CONFLICT',
        'Perangkat ini sudah terhubung dengan akun FixIt lain.',
        corsHeaders,
        correlationId,
      );
    }

    if (existingDevice?.user_id && !tokenRow.issuer_user_id && tokenRow.guest_session_id) {
      return optionAError(
        403,
        'DEVICE_OWNERSHIP_CONFLICT',
        'Perangkat ini sudah terhubung dengan akun FixIt. Silakan masuk akun untuk memindainya.',
        corsHeaders,
        correlationId,
      );
    }

    const {data: consumedRows, error: consumeErr} = await serviceClient
      .from('device_claim_tokens')
      .update({used_at: nowIso})
      .eq('id', tokenRow.id)
      .is('used_at', null)
      .select('id');

    if (consumeErr || !consumedRows || consumedRows.length === 0) {
      return optionAError(
        401,
        'CLAIM_TOKEN_ALREADY_USED',
        'Token klaim perangkat sudah digunakan sebelumnya.',
        corsHeaders,
        correlationId,
      );
    }

    const nextUserId = tokenRow.issuer_user_id ?? existingDevice?.user_id ?? null;
    const nextClaimStatus = nextUserId ? 'account_linked' : 'guest_claimed';
    let targetDeviceId = existingDevice?.id ?? '';
    let finalDeviceName = existingDevice?.device_name ?? requestedDeviceName;

    if (existingDevice) {
      await serviceClient
        .from('devices')
        .update({
          user_id: nextUserId,
          claim_status: nextClaimStatus,
          claimed_at: existingDevice.claimed_at ?? nowIso,
          operating_system: osName,
          os_family: osFamily,
          os_version: osVersion,
          architecture,
          hostname,
          processor_name: processorName,
          agent_version: agentVersion,
          device_status: 'active',
          is_online: true,
          last_seen_at: nowIso,
        })
        .eq('id', existingDevice.id);
    } else {
      const {data: insertedDevice, error: devInsErr} = await serviceClient
        .from('devices')
        .insert({
          user_id: nextUserId,
          device_uuid: deviceUuid,
          device_name: requestedDeviceName,
          operating_system: osName,
          os_family: osFamily,
          os_version: osVersion,
          architecture,
          hostname,
          processor_name: processorName,
          agent_version: agentVersion,
          device_status: 'active',
          claim_status: nextClaimStatus,
          claimed_at: nowIso,
          paired_at: nowIso,
          is_online: true,
          last_seen_at: nowIso,
        })
        .select('id, device_name')
        .single();

      if (devInsErr || !insertedDevice) {
        return optionAError(
          500,
          'DEVICE_REGISTER_FAILED',
          'Gagal mendaftarkan perangkat melalui token klaim.',
          corsHeaders,
          correlationId,
        );
      }
      targetDeviceId = insertedDevice.id;
      finalDeviceName = insertedDevice.device_name;
    }

    const {data: maxVerRow} = await serviceClient
      .from('device_credentials')
      .select('credential_version')
      .eq('device_id', targetDeviceId)
      .order('credential_version', {ascending: false})
      .limit(1)
      .maybeSingle();

    const nextCredVersion = Number(maxVerRow?.credential_version ?? 0) + 1;
    const rawDeviceToken = generateDeviceToken();
    const deviceTokenHash = await sha256Hex(rawDeviceToken, true);

    await serviceClient
      .from('device_credentials')
      .update({revoked_at: nowIso})
      .eq('device_id', targetDeviceId)
      .is('revoked_at', null);

    const {error: credInsErr} = await serviceClient.from('device_credentials').insert({
      device_id: targetDeviceId,
      credential_hash: deviceTokenHash,
      credential_version: nextCredVersion,
    });

    if (credInsErr) {
      return optionAError(
        500,
        'CREDENTIAL_ISSUE_FAILED',
        'Gagal menerbitkan kredensial perangkat baru.',
        corsHeaders,
        correlationId,
      );
    }

    if (tokenRow.guest_session_id && !nextUserId) {
      await serviceClient
        .from('guest_device_sessions')
        .update({device_id: targetDeviceId, last_seen_at: nowIso})
        .eq('id', tokenRow.guest_session_id)
        .is('revoked_at', null);
    }

    let claimedScanJob: Record<string, unknown> | null = null;
    if (tokenRow.scan_session_id) {
      const {data: updatedJob} = await serviceClient
        .from('diagnosis_jobs')
        .update({
          device_id: targetDeviceId,
          user_id: nextUserId,
          status: 'claimed',
          claimed_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', tokenRow.scan_session_id)
        .in('status', ['waiting_for_agent', 'pending'])
        .select('id, category_id, requested_symptoms, status, expires_at')
        .maybeSingle();
      if (updatedJob) {
        claimedScanJob = updatedJob as Record<string, unknown>;
      }
    }

    await serviceClient
      .from('device_claim_tokens')
      .update({
        device_id: targetDeviceId,
        claimed_mode: nextClaimStatus,
        claimed_by_user_id: tokenRow.issuer_user_id ?? null,
      })
      .eq('id', tokenRow.id);

    if (tokenRow.guest_session_id) {
      await notifyGuestSessionById(serviceClient, tokenRow.guest_session_id, 'job_claimed', {
        device_id: targetDeviceId,
        scan_session_id: tokenRow.scan_session_id,
      });
    }
    await notifyGuestDeviceSessions(serviceClient, targetDeviceId, 'device_updated');

    return optionASuccess(
      {
        mode: 'agent_claimed',
        device_id: targetDeviceId,
        device_uuid: deviceUuid,
        device_name: finalDeviceName,
        device_token: rawDeviceToken,
        credential_version: nextCredVersion,
        claim_status: nextClaimStatus,
        scan_session_id: claimedScanJob?.id ?? tokenRow.scan_session_id ?? null,
        scan_job: claimedScanJob,
        poll_interval_seconds: 2.5,
        heartbeat_interval_seconds: 20.0,
      },
      200,
      corsHeaders,
      correlationId,
    );
  }

  // --------------------------------------------------------------------------
  // Mode A (Existing): Browser exchanges Agent-issued claim token
  // --------------------------------------------------------------------------
  if (!tokenRow.device_id) {
    return jsonError(
      422,
      'Token klaim website harus ditukar oleh FixIt Diagnostic Agent, bukan browser.',
      corsHeaders,
    );
  }

  const {data: device, error: devErr} = await serviceClient
    .from('devices')
    .select(
      'id, user_id, device_name, operating_system, os_family, claim_status, claimed_at, device_status, revoked_at',
    )
    .eq('id', tokenRow.device_id)
    .is('revoked_at', null)
    .neq('device_status', 'revoked')
    .maybeSingle();

  if (devErr || !device) {
    return jsonError(
      404,
      'Perangkat terkait token klaim ini sudah tidak aktif atau telah dicabut.',
      corsHeaders,
    );
  }

  const user = await verifyUserJwt(req, serviceClient);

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
