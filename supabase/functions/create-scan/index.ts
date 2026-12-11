import {
  buildCorsHeaders,
  getCorrelationId,
  handlePreflight,
  optionAError,
  optionASuccess,
} from '../_shared/cors.ts';
import {
  generateClaimToken,
  generateGuestSessionToken,
  generateRealtimeTopic,
  sha256Hex,
} from '../_shared/crypto.ts';
import {VALID_SYMPTOM_CODES} from '../_shared/knowledgeBaseCatalog.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  notifyGuestSessionById,
  verifyGuestSessionOptionalDevice,
  verifyUserJwt,
} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

function sanitizeSymptoms(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .map((item) => cleanText(item, 16, '').toUpperCase())
    .filter((code) => VALID_SYMPTOM_CODES.has(code));
  return Array.from(new Set(cleaned)).slice(0, 15);
}

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);
  const correlationId = getCorrelationId(req);

  if (req.method !== 'POST') {
    return optionAError(
      405,
      'METHOD_NOT_ALLOWED',
      'Metode tidak diizinkan. Gunakan POST.',
      corsHeaders,
      correlationId,
    );
  }

  const rate = checkRateLimit(clientRateKey(req, 'create_scan'), 25, 60_000);
  if (rate.limited) {
    return optionAError(
      429,
      'RATE_LIMITED',
      'Terlalu banyak permintaan pembuatan scan. Coba lagi sebentar lagi.',
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
      correlationId,
    );
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return optionAError(
      500,
      'SERVER_CONFIG_ERROR',
      'Konfigurasi server create-scan belum lengkap.',
      corsHeaders,
      correlationId,
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return optionAError(
      parsedBody.status,
      'INVALID_JSON',
      parsedBody.detail,
      corsHeaders,
      correlationId,
    );
  }
  const body = parsedBody.data;

  const requestedDeviceId = cleanText(body.device_id, 64, '');
  if (requestedDeviceId && !isValidUuid(requestedDeviceId)) {
    return optionAError(
      422,
      'INVALID_DEVICE_ID',
      'device_id wajib berupa UUID yang valid.',
      corsHeaders,
      correlationId,
    );
  }

  const categoryId = cleanText(body.category_id, 64, '') || null;
  const symptomIds = sanitizeSymptoms(body.symptom_ids);
  const preferClaim = body.prefer_claim === true;

  const user = await verifyUserJwt(req, serviceClient);
  const guestSession = user
    ? null
    : await verifyGuestSessionOptionalDevice(req, serviceClient);

  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  let resolvedDeviceId: string | null = null;
  let resolvedUserId: string | null = user?.id ?? null;
  let resolvedGuestSessionId: string | null = guestSession?.session_id ?? null;
  let issuedGuestSessionToken: string | null = null;
  let issuedRealtimeTopic: string | null = guestSession?.realtime_topic ?? null;

  if (user) {
    if (requestedDeviceId) {
      const {data: ownedDevice, error: devErr} = await serviceClient
        .from('devices')
        .select('id, user_id, device_status, revoked_at')
        .eq('id', requestedDeviceId)
        .eq('user_id', user.id)
        .is('revoked_at', null)
        .neq('device_status', 'revoked')
        .maybeSingle();

      if (devErr || !ownedDevice) {
        return optionAError(
          404,
          'DEVICE_NOT_FOUND',
          'Perangkat tidak ditemukan, tidak dimiliki akun ini, atau telah dicabut.',
          corsHeaders,
          correlationId,
        );
      }
      resolvedDeviceId = ownedDevice.id;
    } else if (!preferClaim) {
      const {data: activeDevices} = await serviceClient
        .from('devices')
        .select('id, is_online, last_seen_at')
        .eq('user_id', user.id)
        .is('revoked_at', null)
        .neq('device_status', 'revoked')
        .order('is_online', {ascending: false})
        .order('last_seen_at', {ascending: false})
        .limit(1);

      if (activeDevices && activeDevices.length > 0) {
        resolvedDeviceId = activeDevices[0].id;
      }
    }
  } else if (guestSession) {
    if (requestedDeviceId && guestSession.device_id !== requestedDeviceId) {
      return optionAError(
        403,
        'DEVICE_FORBIDDEN',
        'Sesi tamu hanya memiliki akses ke perangkat yang tertaut padanya.',
        corsHeaders,
        correlationId,
      );
    }
    resolvedDeviceId = guestSession.device_id;
  } else {
    // Visitor without login or active guest session -> create an isolated pre-claim guest session
    const rawGuestToken = generateGuestSessionToken();
    const guestHash = await sha256Hex(rawGuestToken, true);
    const topic = generateRealtimeTopic();
    const guestExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const {data: newGuest, error: guestInsertErr} = await serviceClient
      .from('guest_device_sessions')
      .insert({
        device_id: null,
        session_token_hash: guestHash,
        realtime_topic: topic,
        expires_at: guestExpiresAt,
        last_seen_at: nowIso,
      })
      .select('id')
      .single();

    if (guestInsertErr || !newGuest) {
      return optionAError(
        500,
        'GUEST_SESSION_CREATE_FAILED',
        'Gagal membuat sesi scan sementara.',
        corsHeaders,
        correlationId,
      );
    }

    resolvedGuestSessionId = newGuest.id;
    issuedGuestSessionToken = rawGuestToken;
    issuedRealtimeTopic = topic;
  }

  const initialStatus = resolvedDeviceId ? 'pending' : 'waiting_for_agent';

  const {data: job, error: jobErr} = await serviceClient
    .from('diagnosis_jobs')
    .insert({
      user_id: resolvedUserId,
      device_id: resolvedDeviceId,
      guest_session_id: resolvedGuestSessionId,
      category_id: categoryId,
      requested_symptoms: symptomIds,
      status: initialStatus,
      requested_at: nowIso,
      expires_at: expiresAt,
      correlation_id: correlationId,
    })
    .select(
      'id, user_id, device_id, guest_session_id, category_id, requested_symptoms, status, requested_at, expires_at, created_at, updated_at',
    )
    .single();

  if (jobErr || !job) {
    return optionAError(
      500,
      'SCAN_SESSION_CREATE_FAILED',
      'Gagal membuat sesi scan pada database cloud.',
      corsHeaders,
      correlationId,
    );
  }

  let claimToken: string | null = null;
  let claimUri: string | null = null;
  let claimExpiresAt: string | null = null;

  if (!resolvedDeviceId) {
    claimToken = generateClaimToken();
    const claimTokenHash = await sha256Hex(claimToken, true);
    claimExpiresAt = expiresAt;

    const {error: claimErr} = await serviceClient.from('device_claim_tokens').insert({
      device_id: null,
      token_hash: claimTokenHash,
      expires_at: claimExpiresAt,
      initiated_by: 'website',
      scan_session_id: job.id,
      issuer_user_id: resolvedUserId,
      guest_session_id: resolvedGuestSessionId,
    });

    if (claimErr) {
      return optionAError(
        500,
        'CLAIM_TOKEN_CREATE_FAILED',
        'Gagal membuat token klaim untuk menghubungkan Windows Agent.',
        corsHeaders,
        correlationId,
      );
    }

    if (resolvedGuestSessionId) {
      await serviceClient
        .from('guest_device_sessions')
        .update({pending_scan_session_id: job.id, last_seen_at: nowIso})
        .eq('id', resolvedGuestSessionId);
    }

    claimUri = `fixit://claim?token=${encodeURIComponent(claimToken)}`;
  }

  if (resolvedDeviceId) {
    await notifyGuestDeviceSessions(serviceClient, resolvedDeviceId, 'job_created');
  } else if (resolvedGuestSessionId) {
    await notifyGuestSessionById(serviceClient, resolvedGuestSessionId, 'job_created', {
      scan_session_id: job.id,
    });
  }

  return optionASuccess(
    {
      scan_session_id: job.id,
      status: job.status,
      device_id: job.device_id,
      category_id: job.category_id,
      requested_symptoms: job.requested_symptoms,
      requested_at: job.requested_at,
      expires_at: job.expires_at,
      claim_token: claimToken,
      claim_uri: claimUri,
      claim_expires_at: claimExpiresAt,
      guest_session_token: issuedGuestSessionToken,
      realtime_topic: issuedRealtimeTopic,
      job,
    },
    201,
    corsHeaders,
    correlationId,
  );
});
