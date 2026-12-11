import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {buildRecommendations} from '../_shared/diagnosis/recommendations.ts';
import {calculateRiskLevel} from '../_shared/diagnosis/risk-level.ts';
import type {EvidenceItem, MatchedRule} from '../_shared/diagnosis/types.ts';
import {
  VALID_DIAGNOSIS_STATUSES,
  VALID_RULE_CODES,
  VALID_SEVERITIES,
  VALID_SYMPTOM_CODES,
} from '../_shared/knowledgeBaseCatalog.ts';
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

function asArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

function asNumber(val: unknown, fallback = 0): number {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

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
    return jsonError(500, 'Konfigurasi server penyimpanan hasil belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`agent_submit:${device.id}`, 60, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Frekuensi pengiriman hasil diagnosis terlalu tinggi.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;

  if (body.consent_granted !== true) {
    return jsonError(400, 'Persetujuan pengguna wajib diberikan sebelum sinkronisasi diagnosis.', corsHeaders);
  }

  if (body.device_id !== undefined && body.device_id !== null && body.device_id !== device.id) {
    return jsonError(403, 'device_id pada payload tidak cocok dengan kredensial perangkat aktif.', corsHeaders);
  }

  const diagnosisId = cleanText(body.diagnosis_id, 64, '');
  if (!isValidUuid(diagnosisId)) {
    return jsonError(422, 'diagnosis_id wajib berupa UUID yang valid.', corsHeaders);
  }

  const rawJobId = body.job_id !== undefined && body.job_id !== null ? cleanText(body.job_id, 64, '') : '';
  if (rawJobId && !isValidUuid(rawJobId)) {
    return jsonError(422, 'job_id wajib berupa UUID yang valid.', corsHeaders);
  }

  const diagnosisStatus = cleanText(body.status, 40, 'no_match');
  if (!VALID_DIAGNOSIS_STATUSES.has(diagnosisStatus)) {
    return jsonError(422, 'Status hasil diagnosis tidak dikenal.', corsHeaders);
  }

  const headerIdem = cleanText(req.headers.get('x-idempotency-key'), 128, '');
  const idempotencyKey = headerIdem || cleanText(body.idempotency_key, 128, '') || diagnosisId;
  const nowIso = new Date().toISOString();

  // Check if job exists & belongs to this device when job_id is supplied
  if (rawJobId) {
    const {data: job, error: jobErr} = await serviceClient
      .from('diagnosis_jobs')
      .select('id, device_id, user_id, status, result_id')
      .eq('id', rawJobId)
      .maybeSingle();

    if (jobErr || !job) {
      return jsonError(404, 'Diagnosis job tidak ditemukan.', corsHeaders);
    }
    if (job.device_id !== device.id) {
      return jsonError(403, 'Job ini tidak dimiliki oleh perangkat aktif.', corsHeaders);
    }
    if (job.status === 'completed' && job.result_id) {
      return jsonResponse(
        {
          synced: true,
          id: job.result_id,
          diagnosis_id: job.result_id,
          job_id: job.id,
          device_id: device.id,
          synced_at: nowIso,
          duplicate: true,
        },
        200,
        corsHeaders,
      );
    }
    if (!['claimed', 'collecting', 'uploading', 'running'].includes(job.status)) {
      return jsonError(409, `Job tidak dapat diselesaikan karena berstatus '${job.status}'.`, corsHeaders);
    }
  }

  // Enforce idempotency on (device_id, idempotency_key)
  const {data: existingDiag} = await serviceClient
    .from('diagnoses')
    .select('id, device_id, synced_at')
    .eq('device_id', device.id)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (existingDiag) {
    if (rawJobId) {
      await serviceClient
        .from('diagnosis_jobs')
        .update({status: 'completed', result_id: existingDiag.id, completed_at: nowIso, updated_at: nowIso})
        .eq('id', rawJobId)
        .eq('device_id', device.id);
    }
    await serviceClient
      .from('devices')
      .update({last_seen_at: nowIso, is_online: true, device_status: 'active'})
      .eq('id', device.id);

    return jsonResponse(
      {
        synced: true,
        id: existingDiag.id,
        diagnosis_id: existingDiag.id,
        job_id: rawJobId || null,
        device_id: existingDiag.device_id,
        synced_at: existingDiag.synced_at ?? nowIso,
        duplicate: true,
      },
      200,
      corsHeaders,
    );
  }

  const matchedRules = asArray(body.matched_rules);
  const selectedSymptoms = asArray(body.selected_symptoms);
  const unknownSymptoms = asArray(body.unknown_symptoms);
  const evidenceItems = asArray(body.evidence);

  // Validate rule_id & symptom codes against official Knowledge Base catalog
  for (const rawSym of selectedSymptoms) {
    if (rawSym && typeof rawSym === 'object') {
      const code = cleanText((rawSym as Record<string, unknown>).id, 16, '').toUpperCase();
      if (code && !VALID_SYMPTOM_CODES.has(code)) {
        return jsonError(422, `Kode gejala '${code}' tidak terdaftar dalam Knowledge Base.`, corsHeaders);
      }
    }
  }
  for (const rawRule of matchedRules) {
    if (rawRule && typeof rawRule === 'object') {
      const ruleCode = cleanText((rawRule as Record<string, unknown>).rule_id, 16, '').toUpperCase();
      if (!ruleCode || !VALID_RULE_CODES.has(ruleCode)) {
        return jsonError(422, `Kode aturan '${ruleCode || '-'}' tidak terdaftar dalam Knowledge Base.`, corsHeaders);
      }
    }
  }

  const topRule =
    matchedRules.length > 0 && typeof matchedRules[0] === 'object' && matchedRules[0] !== null
      ? (matchedRules[0] as Record<string, unknown>)
      : null;

  const topConclusion =
    cleanText(body.top_conclusion, 240, '') ||
    (topRule ? cleanText(topRule.title, 240, '') : '') ||
    null;

  const confidenceScore =
    body.highest_match_pct !== undefined
      ? asNumber(body.highest_match_pct, 0)
      : topRule
        ? asNumber(topRule.match_percentage, 0)
        : 0;

  const diagnosisSummary = cleanText(
    body.summary_message,
    1000,
    'Diagnosis lokal selesai diproses.',
  );
  const diagnosedAt = cleanText(body.diagnosed_at ?? body.timestamp, 64, nowIso);
  const agentVersion = cleanText(body.agent_version, 32, device.agent_version);
  const kbVersion = cleanText(body.knowledge_base_version, 32, '') || null;
  const categoryId = cleanText(body.category_id, 64, '') || null;

  const normalizedMatchedRules: MatchedRule[] = matchedRules
    .filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === 'object')
    .map((rule) => ({
      rule_id: cleanText(rule.rule_id, 32, '').toUpperCase(),
      title: cleanText(rule.title, 240, ''),
      category_id: cleanText(rule.category_id, 64, 'umum'),
      category_name: cleanText(rule.category_name, 120, 'Umum'),
      severity: VALID_SEVERITIES.has(cleanText(rule.severity, 32, 'sedang').toLowerCase())
        ? (cleanText(rule.severity, 32, 'sedang').toLowerCase() as 'tinggi' | 'sedang' | 'rendah')
        : 'sedang',
      match_type: cleanText(rule.match_type, 32, 'partial') === 'full' ? 'full' : 'partial',
      match_label: cleanText(rule.match_label, 80, 'Terpenuhi Sebagian'),
      match_percentage: asNumber(rule.match_percentage, 0),
      matched_count: Math.trunc(asNumber(rule.matched_count, 0)),
      total_conditions: Math.trunc(asNumber(rule.total_conditions, 0)),
      matched_symptoms: [],
      missing_symptoms: [],
      conclusion: cleanText(rule.conclusion, 1000, ''),
      reason: cleanText(rule.reason, 2000, ''),
      solutions: asArray(rule.solutions).map((s) => cleanText(s, 500, '')).filter(Boolean),
      derived_fact: cleanText(rule.derived_fact, 80, 'F_LOCAL'),
    }));

  const typedEvidence: EvidenceItem[] = evidenceItems
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      fact_id: cleanText(item.fact_id, 32, ''),
      component: cleanText(item.component, 80, ''),
      observed: cleanText(item.observed, 200, ''),
      threshold: cleanText(item.threshold, 200, ''),
      status: cleanText(item.status, 16, 'warning') === 'critical' ? 'critical' : 'warning',
    }));

  const unsupportedSensorsList = asArray(body.unsupported_sensors)
    .map((item) => cleanText(item, 200, ''))
    .filter(Boolean);

  const computedRiskLevel = calculateRiskLevel({
    matchedRules: normalizedMatchedRules,
    evidence: typedEvidence,
    measuredSensorCount: typedEvidence.length > 0 ? typedEvidence.length : 1,
    hasUserSymptoms: selectedSymptoms.length > 0,
  });

  const computedRecommendations = buildRecommendations({
    matchedRules: normalizedMatchedRules,
    unsupportedSensors: unsupportedSensorsList,
    riskLevel: computedRiskLevel,
  });

  const {error: insertDiagErr} = await serviceClient.from('diagnoses').insert({
    id: diagnosisId,
    user_id: device.user_id,
    device_id: device.id,
    job_id: rawJobId || null,
    idempotency_key: idempotencyKey,
    category_id: categoryId,
    source_type: 'local_agent',
    diagnosis_status: diagnosisStatus,
    diagnosis_summary: diagnosisSummary,
    confidence_score: Math.max(0, Math.min(100, confidenceScore)),
    top_conclusion: topConclusion,
    risk_level: computedRiskLevel,
    recommendations: computedRecommendations,
    engine_version: agentVersion,
    engine_source: 'local_agent',
    schema_version: '1.0',
    agent_version: agentVersion,
    knowledge_base_version: kbVersion,
    collected_facts: asArray(body.collected_facts),
    evidence: evidenceItems,
    unsupported_sensors: unsupportedSensorsList,
    telemetry_snapshot:
      body.telemetry_snapshot && typeof body.telemetry_snapshot === 'object'
        ? body.telemetry_snapshot
        : null,
    inference_trace: asArray(body.inference_trace),
    diagnosed_at: diagnosedAt,
    synced_at: nowIso,
  });

  if (insertDiagErr) {
    const {data: raceDiag} = await serviceClient
      .from('diagnoses')
      .select('id, device_id, synced_at')
      .eq('device_id', device.id)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();

    if (raceDiag) {
      return jsonResponse(
        {
          synced: true,
          id: raceDiag.id,
          diagnosis_id: raceDiag.id,
          job_id: rawJobId || null,
          device_id: raceDiag.device_id,
          synced_at: raceDiag.synced_at ?? nowIso,
          duplicate: true,
        },
        200,
        corsHeaders,
      );
    }
    return jsonError(500, 'Gagal menyimpan hasil diagnosis ke database cloud.', corsHeaders);
  }

  const observedByFact = new Map<string, string>();
  for (const item of evidenceItems) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const fid = cleanText(rec.fact_id, 32, '');
      const obs = cleanText(rec.observed, 200, '');
      if (fid && obs && !observedByFact.has(fid)) {
        observedByFact.set(fid, obs);
      }
    }
  }

  const symptomRows: Array<Record<string, unknown>> = [];
  for (const sym of selectedSymptoms) {
    if (sym && typeof sym === 'object') {
      const s = sym as Record<string, unknown>;
      const code = cleanText(s.id, 32, '').toUpperCase();
      if (!code) continue;
      symptomRows.push({
        diagnosis_id: diagnosisId,
        symptom_code: code,
        symptom_name: cleanText(s.label, 300, code),
        description: cleanText(s.description, 500, '') || null,
        detected_value: observedByFact.get(code) ?? null,
        is_unknown: false,
      });
    }
  }
  for (const unk of unknownSymptoms) {
    const code = cleanText(unk, 64, '');
    if (code) {
      symptomRows.push({
        diagnosis_id: diagnosisId,
        symptom_code: code,
        symptom_name: code,
        description: null,
        detected_value: null,
        is_unknown: true,
      });
    }
  }

  if (symptomRows.length > 0) {
    await serviceClient.from('diagnosis_symptoms').insert(symptomRows);
  }

  const resultRows: Array<Record<string, unknown>> = [];
  matchedRules.forEach((rawRule, index) => {
    if (!rawRule || typeof rawRule !== 'object') return;
    const rule = rawRule as Record<string, unknown>;
    const solutions = asArray(rule.solutions).map((step) => cleanText(step, 500, '')).filter(Boolean);
    const reasonText = cleanText(rule.reason, 2000, '');
    const conclusionText = cleanText(rule.conclusion, 1000, cleanText(rule.title, 240, 'Aturan Cocok'));
    const rawSeverity = cleanText(rule.severity, 32, 'sedang').toLowerCase();
    const priority = VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : 'sedang';

    resultRows.push({
      diagnosis_id: diagnosisId,
      rule_code: cleanText(rule.rule_id, 32, `R${index + 1}`).toUpperCase(),
      title: cleanText(rule.title, 240, 'Hasil Diagnosis'),
      category_id: cleanText(rule.category_id, 64, 'umum'),
      category_name: cleanText(rule.category_name, 120, 'Umum'),
      suspected_cause: conclusionText,
      recommendation: solutions[0] ?? reasonText,
      solutions,
      priority,
      match_type: cleanText(rule.match_type, 32, 'partial') === 'full' ? 'full' : 'partial',
      match_label: cleanText(rule.match_label, 80, 'Terpenuhi Sebagian'),
      match_percentage: Math.max(0, Math.min(100, asNumber(rule.match_percentage, 0))),
      matched_count: Math.max(0, Math.trunc(asNumber(rule.matched_count, 0))),
      total_conditions: Math.max(0, Math.trunc(asNumber(rule.total_conditions, 0))),
      matched_symptoms: asArray(rule.matched_symptoms),
      missing_symptoms: asArray(rule.missing_symptoms),
      reason: reasonText,
      derived_fact: cleanText(rule.derived_fact, 80, 'F_LOCAL'),
      rank_order: index,
    });
  });

  if (resultRows.length > 0) {
    await serviceClient.from('diagnosis_results').insert(resultRows);
  }

  if (rawJobId) {
    await serviceClient
      .from('diagnosis_jobs')
      .update({
        status: 'completed',
        result_id: diagnosisId,
        completed_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', rawJobId)
      .eq('device_id', device.id);
  }

  const telemetrySnapshot = sanitizeTelemetrySnapshot(body.telemetry_snapshot);
  const devicePatch: Record<string, unknown> = {
    last_seen_at: nowIso,
    last_sync_at: nowIso,
    is_online: true,
    device_status: 'active',
    agent_version: agentVersion,
  };
  if (telemetrySnapshot) {
    devicePatch.latest_telemetry = telemetrySnapshot;
    devicePatch.latest_telemetry_at = nowIso;
  }

  await serviceClient
    .from('devices')
    .update(devicePatch)
    .eq('id', device.id);

  await notifyGuestDeviceSessions(serviceClient, device.id, 'diagnosis_synced');

  return jsonResponse(
    {
      synced: true,
      id: diagnosisId,
      diagnosis_id: diagnosisId,
      job_id: rawJobId || null,
      device_id: device.id,
      synced_at: nowIso,
      duplicate: false,
    },
    201,
    corsHeaders,
  );
});
