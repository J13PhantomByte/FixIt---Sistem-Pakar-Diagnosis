import {
  buildCorsHeaders,
  getCorrelationId,
  handlePreflight,
  optionAError,
  optionASuccess,
} from '../_shared/cors.ts';
import {
  EDGE_ENGINE_VERSION,
  KNOWLEDGE_BASE_VERSION,
  TELEMETRY_SCHEMA_VERSION,
  validateTelemetryPayload,
} from '../_shared/diagnosis/facts.ts';
import {evaluateTelemetryDiagnosis} from '../_shared/diagnosis/forward-chaining.ts';
import {VALID_SYMPTOM_CODES} from '../_shared/knowledgeBaseCatalog.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  verifyDeviceCredential,
} from '../_shared/supabase.ts';
import {
  cleanText,
  isValidUuid,
  readJsonBody,
  sanitizeTelemetrySnapshot,
} from '../_shared/validation.ts';

function sanitizeSymptoms(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .map((item) => cleanText(item, 16, '').toUpperCase())
    .filter((code) => VALID_SYMPTOM_CODES.has(code));
  return Array.from(new Set(cleaned)).slice(0, 15);
}

async function fetchStoredReportData(
  serviceClient: ReturnType<typeof getServiceClient>,
  diagnosisId: string,
  scanSessionId: string | null,
  deviceId: string,
  duplicate: boolean,
) {
  const {data: diag} = await serviceClient
    .from('diagnoses')
    .select(
      'id, device_id, job_id, diagnosis_status, diagnosis_summary, confidence_score, top_conclusion, risk_level, detected_facts, recommendations, collected_facts, evidence, unsupported_sensors, inference_trace, engine_version, engine_source, knowledge_base_version, schema_version, diagnosed_at, synced_at',
    )
    .eq('id', diagnosisId)
    .maybeSingle();

  const {data: results} = await serviceClient
    .from('diagnosis_results')
    .select(
      'rule_code, title, category_id, category_name, suspected_cause, solutions, priority, match_type, match_label, match_percentage, matched_count, total_conditions, matched_symptoms, missing_symptoms, reason, derived_fact, rank_order',
    )
    .eq('diagnosis_id', diagnosisId)
    .order('rank_order', {ascending: true});

  const matchedRules = (results ?? []).map((r) => ({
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
    solutions: r.solutions ?? [],
    derived_fact: r.derived_fact,
  }));

  return {
    report_id: diagnosisId,
    diagnosis_id: diagnosisId,
    scan_session_id: diag?.job_id ?? scanSessionId,
    device_id: diag?.device_id ?? deviceId,
    status: diag?.diagnosis_status ?? 'no_match',
    risk_level: diag?.risk_level ?? 'rendah',
    top_conclusion: diag?.top_conclusion ?? null,
    highest_match_pct: Number(diag?.confidence_score ?? 0),
    summary_message: diag?.diagnosis_summary ?? '',
    detected_facts: diag?.detected_facts ?? [],
    collected_facts: diag?.collected_facts ?? [],
    recommendations: diag?.recommendations ?? [],
    matched_rules: matchedRules,
    evidence: diag?.evidence ?? [],
    unsupported_sensors: diag?.unsupported_sensors ?? [],
    inference_trace: diag?.inference_trace ?? [],
    engine_version: diag?.engine_version ?? EDGE_ENGINE_VERSION,
    engine_source: diag?.engine_source ?? 'edge_function',
    knowledge_base_version: diag?.knowledge_base_version ?? KNOWLEDGE_BASE_VERSION,
    schema_version: diag?.schema_version ?? TELEMETRY_SCHEMA_VERSION,
    diagnosed_at: diag?.diagnosed_at ?? new Date().toISOString(),
    synced_at: diag?.synced_at ?? new Date().toISOString(),
    duplicate,
  };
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

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return optionAError(
      500,
      'SERVER_CONFIG_ERROR',
      'Konfigurasi server telemetry belum lengkap.',
      corsHeaders,
      correlationId,
    );
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return optionAError(
      401,
      'UNAUTHORIZED_DEVICE',
      'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.',
      corsHeaders,
      correlationId,
    );
  }

  const rate = checkRateLimit(`submit_telemetry:${device.id}`, 60, 60_000);
  if (rate.limited) {
    return optionAError(
      429,
      'RATE_LIMITED',
      'Frekuensi pengiriman telemetry terlalu tinggi.',
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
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

  const schemaVersion = cleanText(body.schema_version, 16, TELEMETRY_SCHEMA_VERSION);
  if (schemaVersion !== TELEMETRY_SCHEMA_VERSION) {
    return optionAError(
      422,
      'UNSUPPORTED_SCHEMA_VERSION',
      `schema_version '${schemaVersion}' tidak didukung. Gunakan '${TELEMETRY_SCHEMA_VERSION}'.`,
      corsHeaders,
      correlationId,
    );
  }

  if (body.consent_granted !== true) {
    return optionAError(
      400,
      'CONSENT_REQUIRED',
      'Persetujuan pengguna wajib diberikan sebelum mengirim telemetry.',
      corsHeaders,
      correlationId,
    );
  }

  if (body.device_id !== undefined && body.device_id !== null && body.device_id !== device.id) {
    return optionAError(
      403,
      'DEVICE_MISMATCH',
      'device_id pada payload tidak cocok dengan kredensial perangkat aktif.',
      corsHeaders,
      correlationId,
    );
  }

  const rawScanSessionId = cleanText(body.scan_session_id ?? body.job_id, 64, '');
  if (rawScanSessionId && !isValidUuid(rawScanSessionId)) {
    return optionAError(
      422,
      'INVALID_SCAN_SESSION_ID',
      'scan_session_id wajib berupa UUID yang valid.',
      corsHeaders,
      correlationId,
    );
  }

  const telemetryCheck = validateTelemetryPayload(body.telemetry);
  if (!telemetryCheck.ok) {
    return optionAError(
      422,
      'INVALID_TELEMETRY',
      telemetryCheck.message,
      corsHeaders,
      correlationId,
    );
  }

  const reportIdCandidate = cleanText(body.diagnosis_id, 64, '');
  const reportId = isValidUuid(reportIdCandidate) ? reportIdCandidate : crypto.randomUUID();
  const headerIdem = cleanText(req.headers.get('x-idempotency-key'), 128, '');
  const idempotencyKey =
    headerIdem || cleanText(body.idempotency_key, 128, '') || reportId;

  const nowIso = new Date().toISOString();
  let scanUserSymptoms = sanitizeSymptoms(body.user_symptoms);
  let scanCategoryId = cleanText(body.category_id, 64, '') || null;
  let scanOwnerUserId: string | null = device.user_id;

  if (rawScanSessionId) {
    const {data: job, error: jobErr} = await serviceClient
      .from('diagnosis_jobs')
      .select('id, device_id, user_id, status, result_id, category_id, requested_symptoms')
      .eq('id', rawScanSessionId)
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

    if (job.device_id !== device.id) {
      return optionAError(
        403,
        'SCAN_SESSION_FORBIDDEN',
        'Sesi scan ini tidak dimiliki oleh perangkat aktif.',
        corsHeaders,
        correlationId,
      );
    }

    if (job.status === 'completed' && job.result_id) {
      const existingData = await fetchStoredReportData(
        serviceClient,
        job.result_id,
        job.id,
        device.id,
        true,
      );
      return optionASuccess(existingData, 200, corsHeaders, correlationId);
    }

    if (
      !['pending', 'claimed', 'collecting', 'uploading', 'running'].includes(job.status)
    ) {
      return optionAError(
        409,
        'SCAN_SESSION_INVALID_STATE',
        `Sesi scan berstatus '${job.status}' dan tidak dapat memproses telemetry baru.`,
        corsHeaders,
        correlationId,
      );
    }

    scanOwnerUserId = job.user_id ?? device.user_id;
    if (!scanCategoryId && job.category_id) {
      scanCategoryId = job.category_id;
    }
    if (scanUserSymptoms.length === 0 && Array.isArray(job.requested_symptoms)) {
      scanUserSymptoms = sanitizeSymptoms(job.requested_symptoms);
    }

    await serviceClient
      .from('diagnosis_jobs')
      .update({
        status: 'processing',
        telemetry_received_at: nowIso,
        processing_started_at: nowIso,
        correlation_id: correlationId,
        updated_at: nowIso,
      })
      .eq('id', job.id)
      .eq('device_id', device.id);

    await notifyGuestDeviceSessions(serviceClient, device.id, 'job_updated');
  }

  // Enforce idempotency on (device_id, idempotency_key)
  const {data: existingDiag} = await serviceClient
    .from('diagnoses')
    .select('id')
    .eq('device_id', device.id)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (existingDiag) {
    if (rawScanSessionId) {
      await serviceClient
        .from('diagnosis_jobs')
        .update({
          status: 'completed',
          result_id: existingDiag.id,
          completed_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', rawScanSessionId)
        .eq('device_id', device.id);
    }
    const duplicateData = await fetchStoredReportData(
      serviceClient,
      existingDiag.id,
      rawScanSessionId || null,
      device.id,
      true,
    );
    return optionASuccess(duplicateData, 200, corsHeaders, correlationId);
  }

  // Run authoritative server-side TypeScript Forward Chaining engine
  const report = evaluateTelemetryDiagnosis({
    telemetry: telemetryCheck.telemetry,
    userSymptoms: scanUserSymptoms,
    categoryId: scanCategoryId,
  });

  const agentVersion = cleanText(
    body.agent_version ?? telemetryCheck.telemetry.agent_version,
    32,
    device.agent_version,
  );
  const collectedAt = cleanText(
    body.collected_at ?? telemetryCheck.telemetry.collected_at,
    64,
    nowIso,
  );
  const safeTelemetrySnapshot =
    sanitizeTelemetrySnapshot(telemetryCheck.telemetry) ?? telemetryCheck.telemetry;

  const {error: insertDiagErr} = await serviceClient.from('diagnoses').insert({
    id: reportId,
    user_id: scanOwnerUserId,
    device_id: device.id,
    job_id: rawScanSessionId || null,
    idempotency_key: idempotencyKey,
    category_id: report.category_id,
    source_type: 'telemetry',
    diagnosis_status: report.status,
    diagnosis_summary: report.summary_message,
    confidence_score: Math.max(0, Math.min(100, report.highest_match_pct)),
    top_conclusion: report.top_conclusion,
    agent_version: agentVersion,
    knowledge_base_version: report.knowledge_base_version,
    risk_level: report.risk_level,
    detected_facts: report.detected_facts,
    recommendations: report.recommendations,
    engine_version: report.engine_version,
    engine_source: report.engine_source,
    schema_version: report.schema_version,
    collected_facts: report.collected_facts,
    evidence: report.evidence,
    unsupported_sensors: report.unsupported_sensors,
    telemetry_snapshot: safeTelemetrySnapshot,
    inference_trace: report.inference_trace,
    diagnosed_at: collectedAt,
    synced_at: nowIso,
  });

  if (insertDiagErr) {
    const {data: raceDiag} = await serviceClient
      .from('diagnoses')
      .select('id')
      .eq('device_id', device.id)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();

    if (raceDiag) {
      const raceData = await fetchStoredReportData(
        serviceClient,
        raceDiag.id,
        rawScanSessionId || null,
        device.id,
        true,
      );
      return optionASuccess(raceData, 200, corsHeaders, correlationId);
    }

    if (rawScanSessionId) {
      await serviceClient
        .from('diagnosis_jobs')
        .update({
          status: 'failed',
          completed_at: nowIso,
          error_code: 'PERSISTENCE_FAILED',
          error_message: 'Gagal menyimpan hasil analisis Forward Chaining di server.',
          updated_at: nowIso,
        })
        .eq('id', rawScanSessionId)
        .eq('device_id', device.id);
    }

    return optionAError(
      500,
      'REPORT_PERSISTENCE_FAILED',
      'Gagal menyimpan laporan diagnosis ke database cloud.',
      corsHeaders,
      correlationId,
    );
  }

  const observedByFact = new Map<string, string>();
  for (const ev of report.evidence) {
    if (!observedByFact.has(ev.fact_id)) {
      observedByFact.set(ev.fact_id, ev.observed);
    }
  }

  const symptomRows = [
    ...report.selected_symptoms.map((s) => ({
      diagnosis_id: reportId,
      symptom_code: s.id,
      symptom_name: s.label,
      description: s.description || null,
      detected_value: observedByFact.get(s.id) ?? null,
      is_unknown: false,
    })),
    ...report.unknown_symptoms.map((code) => ({
      diagnosis_id: reportId,
      symptom_code: code,
      symptom_name: code,
      description: null,
      detected_value: null,
      is_unknown: true,
    })),
  ];

  if (symptomRows.length > 0) {
    await serviceClient.from('diagnosis_symptoms').insert(symptomRows);
  }

  if (report.matched_rules.length > 0) {
    const resultRows = report.matched_rules.map((rule, index) => ({
      diagnosis_id: reportId,
      rule_code: rule.rule_id,
      title: rule.title,
      category_id: rule.category_id,
      category_name: rule.category_name,
      suspected_cause: rule.conclusion,
      recommendation: rule.solutions[0] ?? rule.reason,
      solutions: rule.solutions,
      priority: rule.severity,
      match_type: rule.match_type,
      match_label: rule.match_label,
      match_percentage: rule.match_percentage,
      matched_count: rule.matched_count,
      total_conditions: rule.total_conditions,
      matched_symptoms: rule.matched_symptoms,
      missing_symptoms: rule.missing_symptoms,
      reason: rule.reason,
      derived_fact: rule.derived_fact,
      rank_order: index,
    }));
    await serviceClient.from('diagnosis_results').insert(resultRows);
  }

  if (rawScanSessionId) {
    await serviceClient
      .from('diagnosis_jobs')
      .update({
        status: 'completed',
        result_id: reportId,
        completed_at: nowIso,
        engine_version: report.engine_version,
        knowledge_base_version: report.knowledge_base_version,
        updated_at: nowIso,
      })
      .eq('id', rawScanSessionId)
      .eq('device_id', device.id);
  }

  await serviceClient
    .from('devices')
    .update({
      last_seen_at: nowIso,
      last_sync_at: nowIso,
      is_online: true,
      device_status: 'active',
      agent_version: agentVersion,
      latest_telemetry: safeTelemetrySnapshot,
      latest_telemetry_at: nowIso,
    })
    .eq('id', device.id);

  await notifyGuestDeviceSessions(serviceClient, device.id, 'diagnosis_synced');

  return optionASuccess(
    {
      report_id: reportId,
      diagnosis_id: reportId,
      scan_session_id: rawScanSessionId || null,
      device_id: device.id,
      status: report.status,
      risk_level: report.risk_level,
      top_conclusion: report.top_conclusion,
      highest_match_pct: report.highest_match_pct,
      summary_message: report.summary_message,
      selected_symptoms: report.selected_symptoms,
      detected_facts: report.detected_facts,
      collected_facts: report.collected_facts,
      recommendations: report.recommendations,
      matched_rules: report.matched_rules,
      evidence: report.evidence,
      unsupported_sensors: report.unsupported_sensors,
      inference_trace: report.inference_trace,
      formula_explanation: report.formula_explanation,
      engine_version: report.engine_version,
      engine_source: report.engine_source,
      knowledge_base_version: report.knowledge_base_version,
      schema_version: report.schema_version,
      diagnosed_at: collectedAt,
      synced_at: nowIso,
      duplicate: false,
    },
    201,
    corsHeaders,
    correlationId,
  );
});
