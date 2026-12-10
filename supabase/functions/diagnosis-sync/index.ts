import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {getServiceClient, verifyDeviceToken} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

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
    return jsonError(500, 'Konfigurasi server sinkronisasi belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceToken(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Token perangkat tidak valid atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`diag_sync:${device.id}`, 60, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Frekuensi sinkronisasi perangkat terlalu tinggi. Coba beberapa detik lagi.'},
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
    return jsonError(
      400,
      'Persetujuan pengguna wajib diberikan sebelum sinkronisasi diagnosis.',
      corsHeaders,
    );
  }

  if (body.device_id !== undefined && body.device_id !== null && body.device_id !== device.id) {
    return jsonError(
      403,
      'device_id pada payload tidak cocok dengan kredensial perangkat aktif.',
      corsHeaders,
    );
  }

  const diagnosisId = cleanText(body.diagnosis_id, 64, '');
  if (!isValidUuid(diagnosisId)) {
    return jsonError(422, 'diagnosis_id wajib berupa UUID yang valid.', corsHeaders);
  }

  const headerIdem = cleanText(req.headers.get('x-idempotency-key'), 128, '');
  const idempotencyKey = headerIdem || cleanText(body.idempotency_key, 128, '') || diagnosisId;
  const nowIso = new Date().toISOString();

  // Enforce idempotency on (device_id, idempotency_key)
  const {data: existingDiag} = await serviceClient
    .from('diagnoses')
    .select('id, device_id, synced_at')
    .eq('device_id', device.id)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (existingDiag) {
    await serviceClient.from('devices').update({last_seen_at: nowIso}).eq('id', device.id);
    return jsonResponse(
      {
        synced: true,
        id: existingDiag.id,
        diagnosis_id: existingDiag.id,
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

  const diagnosisStatus = cleanText(body.status, 40, 'no_match');
  const diagnosisSummary = cleanText(
    body.summary_message,
    1000,
    'Diagnosis lokal selesai diproses.',
  );
  const diagnosedAt = cleanText(body.diagnosed_at ?? body.timestamp, 64, nowIso);
  const agentVersion = cleanText(body.agent_version, 32, device.agent_version);
  const kbVersion = cleanText(body.knowledge_base_version, 32, '') || null;
  const categoryId = cleanText(body.category_id, 64, '') || null;

  const {error: insertDiagErr} = await serviceClient.from('diagnoses').insert({
    id: diagnosisId,
    user_id: device.user_id,
    device_id: device.id,
    idempotency_key: idempotencyKey,
    category_id: categoryId,
    source_type: 'local_agent',
    diagnosis_status: diagnosisStatus,
    diagnosis_summary: diagnosisSummary,
    confidence_score: Math.max(0, Math.min(100, confidenceScore)),
    top_conclusion: topConclusion,
    agent_version: agentVersion,
    knowledge_base_version: kbVersion,
    collected_facts: asArray(body.collected_facts),
    evidence: evidenceItems,
    unsupported_sensors: asArray(body.unsupported_sensors),
    telemetry_snapshot:
      body.telemetry_snapshot && typeof body.telemetry_snapshot === 'object'
        ? body.telemetry_snapshot
        : null,
    inference_trace: asArray(body.inference_trace),
    diagnosed_at: diagnosedAt,
    synced_at: nowIso,
  });

  if (insertDiagErr) {
    // Handle concurrent duplicate insert cleanly via existing record check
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

  // Map observed values from evidence to matching symptom codes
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
      const code = cleanText(s.id, 32, '');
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
    resultRows.push({
      diagnosis_id: diagnosisId,
      rule_code: cleanText(rule.rule_id, 32, `R${index + 1}`),
      title: cleanText(rule.title, 240, 'Hasil Diagnosis'),
      category_id: cleanText(rule.category_id, 64, 'umum'),
      category_name: cleanText(rule.category_name, 120, 'Umum'),
      suspected_cause: conclusionText,
      recommendation: solutions[0] ?? reasonText,
      solutions,
      priority: cleanText(rule.severity, 32, 'sedang'),
      match_type: cleanText(rule.match_type, 32, 'partial'),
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

  await serviceClient
    .from('devices')
    .update({
      last_seen_at: nowIso,
      last_sync_at: nowIso,
      agent_version: agentVersion,
    })
    .eq('id', device.id);

  return jsonResponse(
    {
      synced: true,
      id: diagnosisId,
      diagnosis_id: diagnosisId,
      device_id: device.id,
      synced_at: nowIso,
      duplicate: false,
    },
    201,
    corsHeaders,
  );
});
