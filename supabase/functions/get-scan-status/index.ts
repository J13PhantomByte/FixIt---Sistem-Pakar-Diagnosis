import {
  buildCorsHeaders,
  getCorrelationId,
  handlePreflight,
  optionAError,
  optionASuccess,
} from '../_shared/cors.ts';
import {checkRateLimit, clientRateKey} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  verifyGuestSessionOptionalDevice,
  verifyUserJwt,
} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);
  const correlationId = getCorrelationId(req);

  if (req.method !== 'GET' && req.method !== 'POST') {
    return optionAError(
      405,
      'METHOD_NOT_ALLOWED',
      'Metode tidak diizinkan. Gunakan GET atau POST.',
      corsHeaders,
      correlationId,
    );
  }

  const rate = checkRateLimit(clientRateKey(req, 'get_scan_status'), 120, 60_000);
  if (rate.limited) {
    return optionAError(
      429,
      'RATE_LIMITED',
      'Terlalu banyak permintaan status scan.',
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
      'Konfigurasi server get-scan-status belum lengkap.',
      corsHeaders,
      correlationId,
    );
  }

  const user = await verifyUserJwt(req, serviceClient);
  const guestSession = user
    ? null
    : await verifyGuestSessionOptionalDevice(req, serviceClient);

  if (!user && !guestSession) {
    return optionAError(
      401,
      'UNAUTHORIZED',
      'Autentikasi akun Supabase atau X-Guest-Session diperlukan untuk melihat status scan.',
      corsHeaders,
      correlationId,
    );
  }

  let scanSessionId = '';
  if (req.method === 'GET') {
    const url = new URL(req.url);
    scanSessionId = cleanText(url.searchParams.get('scan_session_id'), 64, '');
  } else {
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
    scanSessionId = cleanText(parsedBody.data.scan_session_id ?? parsedBody.data.job_id, 64, '');
  }

  if (!isValidUuid(scanSessionId)) {
    return optionAError(
      422,
      'INVALID_SCAN_SESSION_ID',
      'scan_session_id wajib berupa UUID yang valid.',
      corsHeaders,
      correlationId,
    );
  }

  const {data: job, error: jobErr} = await serviceClient
    .from('diagnosis_jobs')
    .select(
      'id, user_id, device_id, guest_session_id, category_id, requested_symptoms, status, requested_at, claimed_at, started_at, telemetry_received_at, processing_started_at, completed_at, expires_at, result_id, error_code, error_message, engine_version, knowledge_base_version, correlation_id, created_at, updated_at',
    )
    .eq('id', scanSessionId)
    .maybeSingle();

  if (jobErr || !job) {
    return optionAError(
      404,
      'SCAN_SESSION_NOT_FOUND',
      'Sesi scan tidak ditemukan.',
      corsHeaders,
      correlationId,
    );
  }

  let authorized = false;
  if (user) {
    if (job.user_id === user.id) {
      authorized = true;
    } else if (job.device_id) {
      const {data: ownedDev} = await serviceClient
        .from('devices')
        .select('id')
        .eq('id', job.device_id)
        .eq('user_id', user.id)
        .maybeSingle();
      if (ownedDev) authorized = true;
    }
  } else if (guestSession) {
    if (job.guest_session_id && job.guest_session_id === guestSession.session_id) {
      authorized = true;
    } else if (
      guestSession.device_id &&
      job.device_id === guestSession.device_id &&
      job.user_id === null
    ) {
      authorized = true;
    }
  }

  if (!authorized) {
    return optionAError(
      403,
      'SCAN_SESSION_FORBIDDEN',
      'Anda tidak memiliki izin mengakses sesi scan ini.',
      corsHeaders,
      correlationId,
    );
  }

  let deviceSummary: Record<string, unknown> | null = null;
  if (job.device_id) {
    const {data: devRow} = await serviceClient
      .from('devices')
      .select(
        'id, device_name, operating_system, os_family, os_version, architecture, hostname, processor_name, agent_version, device_status, claim_status, is_online, heartbeat_timeout_seconds, last_seen_at, last_sync_at, latest_telemetry, latest_telemetry_at',
      )
      .eq('id', job.device_id)
      .maybeSingle();
    if (devRow) {
      deviceSummary = devRow as Record<string, unknown>;
    }
  }

  let reportData: Record<string, unknown> | null = null;
  if (job.result_id) {
    const {data: diag} = await serviceClient
      .from('diagnoses')
      .select(
        'id, device_id, category_id, source_type, diagnosis_status, diagnosis_summary, confidence_score, top_conclusion, agent_version, knowledge_base_version, risk_level, detected_facts, recommendations, engine_version, engine_source, schema_version, collected_facts, evidence, unsupported_sensors, telemetry_snapshot, inference_trace, diagnosed_at, synced_at, created_at',
      )
      .eq('id', job.result_id)
      .maybeSingle();

    if (diag) {
      const [{data: symptoms}, {data: results}] = await Promise.all([
        serviceClient
          .from('diagnosis_symptoms')
          .select('symptom_code, symptom_name, description, is_unknown')
          .eq('diagnosis_id', diag.id),
        serviceClient
          .from('diagnosis_results')
          .select(
            'rule_code, title, category_id, category_name, suspected_cause, recommendation, solutions, priority, match_type, match_label, match_percentage, matched_count, total_conditions, matched_symptoms, missing_symptoms, reason, derived_fact, rank_order',
          )
          .eq('diagnosis_id', diag.id)
          .order('rank_order', {ascending: true}),
      ]);

      const validSymptoms = (symptoms ?? [])
        .filter((s) => !s.is_unknown)
        .map((s) => ({id: s.symptom_code, label: s.symptom_name, description: s.description}));
      const unknownSymptoms = (symptoms ?? [])
        .filter((s) => s.is_unknown)
        .map((s) => s.symptom_code);

      reportData = {
        id: diag.id,
        diagnosis_id: diag.id,
        device_id: diag.device_id ?? '',
        device_name: (deviceSummary?.device_name as string) ?? 'Perangkat Agent',
        device_os_name: (deviceSummary?.operating_system as string) ?? '-',
        hostname: (deviceSummary?.hostname as string) ?? '-',
        category_id: diag.category_id,
        source_type: diag.source_type,
        status: diag.diagnosis_status,
        risk_level: diag.risk_level ?? 'rendah',
        detected_facts: diag.detected_facts ?? [],
        recommendations: diag.recommendations ?? [],
        engine_version: diag.engine_version ?? null,
        engine_source: diag.engine_source ?? 'edge_function',
        schema_version: diag.schema_version ?? '1.0',
        agent_version: diag.agent_version,
        knowledge_base_version: diag.knowledge_base_version,
        symptom_count: validSymptoms.length,
        selected_symptoms: validSymptoms,
        unknown_symptoms: unknownSymptoms,
        collected_facts: diag.collected_facts ?? [],
        evidence: diag.evidence ?? [],
        unsupported_sensors: diag.unsupported_sensors ?? [],
        telemetry_snapshot: diag.telemetry_snapshot ?? null,
        matched_rules: (results ?? []).map((r) => ({
          rule_id: r.rule_code,
          title: r.title,
          category_id: r.category_id,
          category_name: r.category_name,
          severity: r.priority,
          match_type: r.match_type === 'full' ? 'full' : 'partial',
          match_label: r.match_label,
          match_percentage: Number(r.match_percentage ?? 0),
          matched_count: Number(r.matched_count ?? 0),
          total_conditions: Number(r.total_conditions ?? 0),
          matched_symptoms: r.matched_symptoms ?? [],
          missing_symptoms: r.missing_symptoms ?? [],
          conclusion: r.suspected_cause,
          reason: r.reason,
          solutions: r.solutions ?? (r.recommendation ? [r.recommendation] : []),
          derived_fact: r.derived_fact,
        })),
        top_conclusion: diag.top_conclusion,
        highest_match_pct: Number(diag.confidence_score ?? 0),
        inference_trace: diag.inference_trace ?? [],
        formula_explanation:
          'Tingkat kecocokan dihitung dengan rumus: (Jumlah gejala/fakta yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%.',
        summary_message: diag.diagnosis_summary,
        diagnosed_at: diag.diagnosed_at,
        synced_at: diag.synced_at ?? diag.created_at,
        created_at: diag.created_at,
      };
    }
  }

  return optionASuccess(
    {
      scan_session: job,
      device: deviceSummary,
      report: reportData,
      server_time: new Date().toISOString(),
    },
    200,
    corsHeaders,
    correlationId,
  );
});
