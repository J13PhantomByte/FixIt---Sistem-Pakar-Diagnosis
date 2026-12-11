import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {VALID_SYMPTOM_CODES} from '../_shared/knowledgeBaseCatalog.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  verifyGuestSession,
} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

interface RawSymptomRow {
  symptom_code: string;
  symptom_name: string;
  description: string | null;
  is_unknown: boolean;
}

interface RawResultRow {
  rule_code: string;
  title: string;
  category_id: string;
  category_name: string;
  suspected_cause: string;
  recommendation: string;
  solutions: string[];
  priority: string;
  match_type: string;
  match_label: string;
  match_percentage: number;
  matched_count: number;
  total_conditions: number;
  matched_symptoms: unknown[];
  missing_symptoms: unknown[];
  reason: string;
  derived_fact: string;
  rank_order: number;
}

interface RawDiagnosisRow {
  id: string;
  device_id: string | null;
  category_id: string | null;
  source_type: string;
  diagnosis_status: string;
  diagnosis_summary: string;
  confidence_score: number;
  top_conclusion: string | null;
  agent_version: string | null;
  knowledge_base_version: string | null;
  risk_level?: string | null;
  detected_facts?: unknown[] | null;
  recommendations?: unknown[] | null;
  engine_version?: string | null;
  engine_source?: string | null;
  schema_version?: string | null;
  collected_facts?: string[] | null;
  evidence?: unknown[] | null;
  unsupported_sensors?: string[] | null;
  telemetry_snapshot?: Record<string, unknown> | null;
  inference_trace?: string[] | null;
  diagnosed_at: string;
  synced_at: string | null;
  created_at: string;
  diagnosis_symptoms?: RawSymptomRow[];
  diagnosis_results?: RawResultRow[];
}

function isEffectiveOnline(
  deviceStatus: string,
  isOnline: boolean,
  lastSeenAt: string,
  heartbeatTimeoutSec: number,
): boolean {
  if (deviceStatus !== 'active' || !isOnline) return false;
  const seenMs = Date.parse(lastSeenAt);
  if (!Number.isFinite(seenMs)) return false;
  const timeoutMs = Math.max(30, heartbeatTimeoutSec || 60) * 1000 + 5000;
  return Date.now() - seenMs <= timeoutMs;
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
    return jsonError(500, 'Konfigurasi server sesi tamu belum lengkap.', corsHeaders);
  }

  const session = await verifyGuestSession(req, serviceClient);
  if (!session) {
    return jsonError(
      401,
      'Sesi tamu perangkat tidak valid, kedaluwarsa, atau perangkat telah ditautkan ke akun.',
      corsHeaders,
    );
  }

  const rate = checkRateLimit(`guest_hub:${session.session_id}`, 90, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Frekuensi permintaan sesi tamu terlalu tinggi.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;
  const action = cleanText(body.action, 40, 'status').toLowerCase();
  const nowIso = new Date().toISOString();

  await serviceClient
    .from('guest_device_sessions')
    .update({last_seen_at: nowIso})
    .eq('id', session.session_id);

  if (action === 'end_guest_session') {
    await serviceClient
      .from('guest_device_sessions')
      .update({revoked_at: nowIso})
      .eq('id', session.session_id);
    return jsonResponse({ended: true, device_id: session.device_id}, 200, corsHeaders);
  }

  if (action === 'revoke_device') {
    await serviceClient
      .from('devices')
      .update({
        device_status: 'revoked',
        is_online: false,
        revoked_at: nowIso,
      })
      .eq('id', session.device_id);

    await serviceClient
      .from('device_credentials')
      .update({revoked_at: nowIso})
      .eq('device_id', session.device_id)
      .is('revoked_at', null);

    await serviceClient
      .from('guest_device_sessions')
      .update({revoked_at: nowIso})
      .eq('device_id', session.device_id)
      .is('revoked_at', null);

    await serviceClient
      .from('device_claim_tokens')
      .update({used_at: nowIso})
      .eq('device_id', session.device_id)
      .is('used_at', null);

    await serviceClient
      .from('diagnosis_jobs')
      .update({status: 'cancelled', completed_at: nowIso, updated_at: nowIso})
      .eq('device_id', session.device_id)
      .in('status', ['pending', 'claimed']);

    return jsonResponse({disconnected: true, revoked: true, device_id: session.device_id}, 200, corsHeaders);
  }

  if (action === 'start_diagnosis') {
    const rawSymptoms = Array.isArray(body.symptom_ids) ? body.symptom_ids : [];
    const cleanSymptoms = Array.from(
      new Set(
        rawSymptoms
          .map((item) => cleanText(item, 16, '').toUpperCase())
          .filter((code) => /^[GT]\d{2}$/.test(code) && VALID_SYMPTOM_CODES.has(code)),
      ),
    ).slice(0, 15);
    const categoryId = cleanText(body.category_id, 64, '') || null;

    const {data: createdJob, error: jobErr} = await serviceClient
      .from('diagnosis_jobs')
      .insert({
        user_id: null,
        device_id: session.device_id,
        category_id: categoryId,
        requested_symptoms: cleanSymptoms,
        status: 'pending',
      })
      .select(
        'id, user_id, device_id, category_id, requested_symptoms, status, requested_at, claimed_at, started_at, completed_at, expires_at, result_id, error_code, error_message, created_at, updated_at',
      )
      .single();

    if (jobErr || !createdJob) {
      return jsonError(500, 'Gagal membuat permintaan diagnosis untuk perangkat ini.', corsHeaders);
    }

    await notifyGuestDeviceSessions(serviceClient, session.device_id, 'job_created');
    return jsonResponse({job: createdJob}, 201, corsHeaders);
  }

  if (action === 'cancel_job') {
    const jobId = cleanText(body.job_id, 64, '');
    if (!isValidUuid(jobId)) {
      return jsonError(422, 'job_id wajib berupa UUID yang valid.', corsHeaders);
    }

    const {data: job, error: lookupErr} = await serviceClient
      .from('diagnosis_jobs')
      .select('id, device_id, status')
      .eq('id', jobId)
      .eq('device_id', session.device_id)
      .maybeSingle();

    if (lookupErr || !job) {
      return jsonError(404, 'Diagnosis job tidak ditemukan pada perangkat sesi tamu ini.', corsHeaders);
    }

    if (job.status !== 'pending' && job.status !== 'claimed') {
      return jsonError(409, `Job tidak dapat dibatalkan karena sudah berstatus '${job.status}'.`, corsHeaders);
    }

    const {data: updatedJob, error: updErr} = await serviceClient
      .from('diagnosis_jobs')
      .update({status: 'cancelled', completed_at: nowIso, updated_at: nowIso})
      .eq('id', jobId)
      .eq('device_id', session.device_id)
      .in('status', ['pending', 'claimed'])
      .select('id, status, completed_at')
      .single();

    if (updErr || !updatedJob) {
      return jsonError(409, 'Status job berubah sebelum pembatalan selesai.', corsHeaders);
    }

    await notifyGuestDeviceSessions(serviceClient, session.device_id, 'job_updated');
    return jsonResponse({cancelled: true, job: updatedJob}, 200, corsHeaders);
  }

  if (action === 'diagnosis_detail') {
    const diagnosisId = cleanText(body.diagnosis_id, 64, '');
    if (!isValidUuid(diagnosisId)) {
      return jsonError(422, 'diagnosis_id wajib berupa UUID yang valid.', corsHeaders);
    }

    const {data: diagData, error: diagErr} = await serviceClient
      .from('diagnoses')
      .select(
        `
        id,
        device_id,
        category_id,
        source_type,
        diagnosis_status,
        diagnosis_summary,
        confidence_score,
        top_conclusion,
        agent_version,
        knowledge_base_version,
        risk_level,
        detected_facts,
        recommendations,
        engine_version,
        engine_source,
        schema_version,
        collected_facts,
        evidence,
        unsupported_sensors,
        telemetry_snapshot,
        inference_trace,
        diagnosed_at,
        synced_at,
        created_at,
        diagnosis_symptoms ( symptom_code, symptom_name, description, is_unknown ),
        diagnosis_results (
          rule_code,
          title,
          category_id,
          category_name,
          suspected_cause,
          recommendation,
          solutions,
          priority,
          match_type,
          match_label,
          match_percentage,
          matched_count,
          total_conditions,
          matched_symptoms,
          missing_symptoms,
          reason,
          derived_fact,
          rank_order
        )
        `,
      )
      .eq('id', diagnosisId)
      .eq('device_id', session.device_id)
      .maybeSingle();

    if (diagErr || !diagData) {
      return jsonError(404, 'Detail diagnosis tidak ditemukan pada perangkat sesi ini.', corsHeaders);
    }

    const row = diagData as unknown as RawDiagnosisRow;
    const allSymptoms = row.diagnosis_symptoms ?? [];
    const validSymptoms = allSymptoms
      .filter((s) => !s.is_unknown)
      .map((s) => ({id: s.symptom_code, label: s.symptom_name, description: s.description}));
    const unknownSymptoms = allSymptoms.filter((s) => s.is_unknown).map((s) => s.symptom_code);
    const orderedResults = [...(row.diagnosis_results ?? [])].sort(
      (a, b) => (a.rank_order ?? 0) - (b.rank_order ?? 0),
    );
    const matchedRules = orderedResults.map((r) => ({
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
    }));

    return jsonResponse(
      {
        diagnosis: {
          id: row.id,
          diagnosis_id: row.id,
          device_id: row.device_id ?? session.device_id,
          device_name: session.device.device_name,
          device_os_name: session.device.operating_system,
          hostname: session.device.hostname,
          category_id: row.category_id,
          source_type: row.source_type,
          status: row.diagnosis_status,
          risk_level: row.risk_level ?? null,
          detected_facts: row.detected_facts ?? [],
          recommendations: row.recommendations ?? [],
          engine_version: row.engine_version ?? null,
          engine_source: row.engine_source ?? null,
          schema_version: row.schema_version ?? '1.0',
          agent_version: row.agent_version,
          knowledge_base_version: row.knowledge_base_version,
          symptom_count: validSymptoms.length,
          selected_symptoms: validSymptoms,
          unknown_symptoms: unknownSymptoms,
          collected_facts: row.collected_facts ?? [],
          evidence: row.evidence ?? [],
          unsupported_sensors: row.unsupported_sensors ?? [],
          telemetry_snapshot: row.telemetry_snapshot ?? null,
          matched_rules: matchedRules,
          matched_rule_count: matchedRules.length,
          matched_rule_ids: matchedRules.map((r) => r.rule_id),
          top_conclusion: row.top_conclusion,
          highest_match_pct: Number(row.confidence_score ?? 0),
          inference_trace: row.inference_trace ?? [],
          formula_explanation:
            'Tingkat kecocokan dihitung dengan rumus: (Jumlah gejala/fakta yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%.',
          summary_message: row.diagnosis_summary,
          diagnosed_at: row.diagnosed_at,
          synced_at: row.synced_at ?? row.created_at,
          created_at: row.created_at,
        },
      },
      200,
      corsHeaders,
    );
  }

  // Default action: 'status'
  const [{data: jobsData}, {data: diagData}, {count: diagCount}] = await Promise.all([
    serviceClient
      .from('diagnosis_jobs')
      .select(
        'id, user_id, device_id, category_id, requested_symptoms, status, requested_at, claimed_at, started_at, completed_at, expires_at, result_id, error_code, error_message, created_at, updated_at',
      )
      .eq('device_id', session.device_id)
      .order('requested_at', {ascending: false})
      .limit(20),
    serviceClient
      .from('diagnoses')
      .select(
        `
        id,
        device_id,
        category_id,
        source_type,
        diagnosis_status,
        diagnosis_summary,
        confidence_score,
        top_conclusion,
        agent_version,
        knowledge_base_version,
        risk_level,
        engine_source,
        engine_version,
        diagnosed_at,
        synced_at,
        created_at,
        diagnosis_symptoms ( symptom_code, symptom_name, description, is_unknown ),
        diagnosis_results ( rule_code, rank_order )
        `,
      )
      .eq('device_id', session.device_id)
      .order('diagnosed_at', {ascending: false})
      .limit(30),
    serviceClient
      .from('diagnoses')
      .select('id', {count: 'exact', head: true})
      .eq('device_id', session.device_id),
  ]);

  const dev = session.device;
  const effectiveOnline = isEffectiveOnline(
    dev.device_status,
    dev.is_online,
    dev.last_seen_at,
    dev.heartbeat_timeout_seconds,
  );

  const mappedDevice = {
    id: dev.id,
    user_id: dev.user_id ?? '',
    device_name: dev.device_name,
    os_family: dev.os_family,
    os_name: dev.operating_system,
    os_version: dev.os_version,
    architecture: dev.architecture,
    hostname: dev.hostname,
    processor_name: dev.processor_name ?? null,
    agent_version: dev.agent_version,
    status: dev.device_status,
    claim_status: dev.claim_status,
    is_online: Boolean(dev.is_online),
    effective_online: effectiveOnline,
    heartbeat_timeout_seconds: Number(dev.heartbeat_timeout_seconds ?? 60) || 60,
    paired_at: dev.paired_at ?? dev.created_at,
    claimed_at: dev.claimed_at,
    last_seen_at: dev.last_seen_at,
    last_sync_at: dev.last_sync_at,
    latest_telemetry: dev.latest_telemetry ?? null,
    latest_telemetry_at: dev.latest_telemetry_at ?? null,
    revoked_at: dev.revoked_at,
    diagnoses_count: diagCount ?? 0,
  };

  const mappedDiagnoses = ((diagData ?? []) as unknown as RawDiagnosisRow[]).map((row) => {
    const validSymptoms = (row.diagnosis_symptoms ?? []).filter((s) => !s.is_unknown);
    const orderedRules = [...(row.diagnosis_results ?? [])].sort(
      (a, b) => (a.rank_order ?? 0) - (b.rank_order ?? 0),
    );
    const ruleIds = orderedRules.map((r) => r.rule_code);

    return {
      id: row.id,
      device_id: row.device_id ?? session.device_id,
      device_name: dev.device_name,
      device_os_name: dev.operating_system,
      hostname: dev.hostname,
      category_id: row.category_id,
      source_type: row.source_type,
      status: row.diagnosis_status,
      risk_level: row.risk_level ?? null,
      engine_source: row.engine_source ?? null,
      engine_version: row.engine_version ?? null,
      agent_version: row.agent_version,
      knowledge_base_version: row.knowledge_base_version,
      symptom_count: validSymptoms.length,
      selected_symptoms: validSymptoms.map((s) => ({
        id: s.symptom_code,
        label: s.symptom_name,
        description: s.description,
      })),
      matched_rule_count: ruleIds.length,
      matched_rule_ids: ruleIds,
      top_conclusion: row.top_conclusion,
      highest_match_pct: Number(row.confidence_score ?? 0),
      summary_message: row.diagnosis_summary,
      diagnosed_at: row.diagnosed_at,
      synced_at: row.synced_at ?? row.created_at,
      created_at: row.created_at,
    };
  });

  return jsonResponse(
    {
      device: mappedDevice,
      jobs: jobsData ?? [],
      diagnoses: mappedDiagnoses,
      total_synced_diagnoses: diagCount ?? mappedDiagnoses.length,
      realtime_topic: session.realtime_topic,
      expires_at: session.expires_at,
      server_time: nowIso,
    },
    200,
    corsHeaders,
  );
});
