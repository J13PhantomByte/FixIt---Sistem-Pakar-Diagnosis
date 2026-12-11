import type {SupabaseClient} from '@supabase/supabase-js';
import {getEdgeFunctionsBaseUrl, getSupabaseClient, getSupabaseConfig} from '../lib/supabase';
import type {
  ClaimDeviceResponse,
  CloudAuthResponse,
  CloudDevice,
  CloudDiagnosisDetail,
  CloudDiagnosisSummary,
  CloudPairingCodeResponse,
  CloudSyncStatusResponse,
  CloudUser,
  CreateScanResponse,
  DetectedFact,
  DiagnosisJob,
  DiagnosisResponse,
  EvidenceItem,
  GuestHubStatusResponse,
  HardwareSnapshot,
  LinkDeviceResponse,
  MatchedRule,
  RecommendationItem,
  RiskLevel,
  ScanStatusResponse,
  SymptomRef,
} from '../types/fixit';
import {ApiError} from './api';
import {
  getActiveSupabaseSession,
  signInWithSupabase,
  signOutFromSupabase,
  signUpWithSupabase,
} from './authService';

function requireClient(clientOverride?: SupabaseClient | null): SupabaseClient {
  const client = clientOverride ?? getSupabaseClient();
  if (!client) {
    throw new ApiError(
      'Konfigurasi Supabase belum diisi. Lengkapi VITE_SUPABASE_URL dan VITE_SUPABASE_PUBLISHABLE_KEY.',
      503,
    );
  }
  return client;
}

async function resolveBearerToken(
  providedToken: string | null | undefined,
  client: SupabaseClient,
): Promise<string> {
  if (providedToken && providedToken.trim()) {
    return providedToken.trim();
  }
  const {data} = await client.auth.getSession();
  const tok = data.session?.access_token;
  if (!tok) {
    throw new ApiError('Sesi login Supabase tidak ditemukan atau telah berakhir.', 401);
  }
  return tok;
}

function extractEdgeErrorMessage(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (record.error && typeof record.error === 'object') {
      const errObj = record.error as Record<string, unknown>;
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim();
      }
    }
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
  }
  return `Permintaan Edge Function gagal dengan kode HTTP ${status}.`;
}

function unwrapOptionAData<T>(data: unknown): T {
  if (
    data &&
    typeof data === 'object' &&
    'success' in data &&
    (data as {success?: unknown}).success === true &&
    'data' in data
  ) {
    return (data as {data: T}).data;
  }
  return data as T;
}

async function callEdgeFunction<T>(
  functionName: string,
  options: {
    method?: 'GET' | 'POST';
    token?: string | null;
    body?: unknown;
    client?: SupabaseClient | null;
  } = {},
): Promise<T> {
  const cfg = getSupabaseConfig();
  const baseUrl = getEdgeFunctionsBaseUrl(cfg.url);
  if (!baseUrl || !cfg.publishableKey) {
    throw new ApiError(
      'Endpoint Supabase Edge Functions belum dikonfigurasi pada environment frontend.',
      503,
    );
  }

  const client = requireClient(options.client);
  const bearer = await resolveBearerToken(options.token, client);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/${functionName}`, {
      method: options.method ?? 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.publishableKey,
        Authorization: `Bearer ${bearer}`,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError(
      'Tidak dapat menghubungi Supabase Edge Functions. Periksa koneksi internet Anda.',
      0,
    );
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    throw new ApiError(extractEdgeErrorMessage(data, response.status), response.status);
  }

  return unwrapOptionAData<T>(data);
}

async function callPublicOrGuestEdgeFunction<T>(
  functionName: string,
  options: {
    method?: 'GET' | 'POST';
    bearerToken?: string | null;
    guestSessionToken?: string | null;
    body?: unknown;
  } = {},
): Promise<T> {
  const cfg = getSupabaseConfig();
  const baseUrl = getEdgeFunctionsBaseUrl(cfg.url);
  if (!baseUrl || !cfg.publishableKey) {
    throw new ApiError(
      'Endpoint Supabase Edge Functions belum dikonfigurasi pada environment frontend.',
      503,
    );
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    apikey: cfg.publishableKey,
  };
  if (options.bearerToken?.trim()) {
    headers.Authorization = `Bearer ${options.bearerToken.trim()}`;
  } else {
    // Edge gateway requires Authorization header; use publishable key when unauthenticated
    headers.Authorization = `Bearer ${cfg.publishableKey}`;
  }
  if (options.guestSessionToken?.trim()) {
    headers['X-Guest-Session'] = options.guestSessionToken.trim();
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/${functionName}`, {
      method: options.method ?? 'POST',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError(
      'Tidak dapat menghubungi Supabase Edge Functions. Periksa koneksi internet Anda.',
      0,
    );
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    throw new ApiError(extractEdgeErrorMessage(data, response.status), response.status);
  }

  return unwrapOptionAData<T>(data);
}

export function isDeviceOnline(
  device: Pick<CloudDevice, 'status' | 'is_online' | 'last_seen_at' | 'heartbeat_timeout_seconds'>,
  nowMs: number = Date.now(),
): boolean {
  if (device.status !== 'active' || !device.is_online) {
    return false;
  }
  const seenMs = Date.parse(device.last_seen_at);
  if (!Number.isFinite(seenMs)) {
    return false;
  }
  const timeoutMs = Math.max(30, device.heartbeat_timeout_seconds || 60) * 1000 + 5000;
  return nowMs - seenMs <= timeoutMs;
}

export async function registerCloudUser(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<CloudAuthResponse & {requiresEmailConfirmation?: boolean; message?: string}> {
  const res = await signUpWithSupabase(params);
  return {
    user: res.user ?? {
      id: '',
      email: params.email.trim(),
      display_name: params.displayName.trim(),
      role: 'authenticated',
      created_at: new Date().toISOString(),
    },
    access_token: res.access_token ?? '',
    expires_at: res.expires_at ?? '',
    requiresEmailConfirmation: res.requiresEmailConfirmation,
    message: res.message,
  };
}

export async function loginCloudUser(params: {
  email: string;
  password: string;
}): Promise<CloudAuthResponse> {
  const res = await signInWithSupabase(params);
  if (!res.user || !res.access_token) {
    throw new ApiError('Masuk akun gagal: sesi tidak valid.', 401);
  }
  return {
    user: res.user,
    access_token: res.access_token,
    expires_at: res.expires_at ?? '',
  };
}

export async function logoutCloudUser(): Promise<{logged_out: boolean}> {
  await signOutFromSupabase();
  return {logged_out: true};
}

export async function fetchCurrentCloudUser(): Promise<CloudUser> {
  const active = await getActiveSupabaseSession();
  if (!active) {
    throw new ApiError('Belum masuk ke akun Supabase.', 401);
  }
  return active.user;
}

export function claimDeviceToken(
  claimToken: string,
  accessToken?: string | null,
): Promise<ClaimDeviceResponse> {
  return callPublicOrGuestEdgeFunction<ClaimDeviceResponse>('claim-device', {
    method: 'POST',
    bearerToken: accessToken,
    body: {claim_token: claimToken.trim()},
  });
}

export function createScanSession(
  params: {
    deviceId?: string | null;
    categoryId?: string | null;
    symptomIds?: string[];
    preferClaim?: boolean;
    accessToken?: string | null;
    guestSessionToken?: string | null;
  } = {},
): Promise<CreateScanResponse> {
  const cleanSymptoms = Array.from(
    new Set(
      (params.symptomIds ?? [])
        .map((id) => id.trim().toUpperCase())
        .filter((id) => /^[GT]\d{2}$/.test(id)),
    ),
  ).slice(0, 15);

  return callPublicOrGuestEdgeFunction<CreateScanResponse>('create-scan', {
    method: 'POST',
    bearerToken: params.accessToken,
    guestSessionToken: params.guestSessionToken,
    body: {
      device_id: params.deviceId?.trim() || null,
      category_id: params.categoryId?.trim() || null,
      symptom_ids: cleanSymptoms,
      prefer_claim: Boolean(params.preferClaim),
    },
  });
}

export function fetchScanStatus(
  scanSessionId: string,
  options: {accessToken?: string | null; guestSessionToken?: string | null} = {},
): Promise<ScanStatusResponse> {
  return callPublicOrGuestEdgeFunction<ScanStatusResponse>('get-scan-status', {
    method: 'POST',
    bearerToken: options.accessToken,
    guestSessionToken: options.guestSessionToken,
    body: {scan_session_id: scanSessionId.trim()},
  });
}

export function fetchGuestDashboardStatus(
  guestSessionToken: string,
): Promise<GuestHubStatusResponse> {
  return callPublicOrGuestEdgeFunction<GuestHubStatusResponse>('guest-device-hub', {
    method: 'POST',
    guestSessionToken,
    body: {action: 'status'},
  });
}

export async function fetchGuestDiagnosisDetail(
  guestSessionToken: string,
  diagnosisId: string,
): Promise<CloudDiagnosisDetail> {
  const res = await callPublicOrGuestEdgeFunction<{diagnosis: CloudDiagnosisDetail}>(
    'guest-device-hub',
    {
      method: 'POST',
      guestSessionToken,
      body: {action: 'diagnosis_detail', diagnosis_id: diagnosisId},
    },
  );
  return res.diagnosis;
}

export async function startGuestDiagnosisJob(
  guestSessionToken: string,
  params: {categoryId?: string | null; symptomIds?: string[]} = {},
): Promise<DiagnosisJob> {
  const cleanSymptoms = Array.from(
    new Set(
      (params.symptomIds ?? [])
        .map((id) => id.trim().toUpperCase())
        .filter((id) => /^[GT]\d{2}$/.test(id)),
    ),
  ).slice(0, 15);
  const res = await callPublicOrGuestEdgeFunction<{job: DiagnosisJob}>('guest-device-hub', {
    method: 'POST',
    guestSessionToken,
    body: {
      action: 'start_diagnosis',
      category_id: params.categoryId?.trim() || null,
      symptom_ids: cleanSymptoms,
    },
  });
  return res.job;
}

export function cancelGuestDiagnosisJob(
  guestSessionToken: string,
  jobId: string,
): Promise<{cancelled: boolean; job: Pick<DiagnosisJob, 'id' | 'status' | 'completed_at'>}> {
  return callPublicOrGuestEdgeFunction<{
    cancelled: boolean;
    job: Pick<DiagnosisJob, 'id' | 'status' | 'completed_at'>;
  }>('guest-device-hub', {
    method: 'POST',
    guestSessionToken,
    body: {action: 'cancel_job', job_id: jobId},
  });
}

export function disconnectGuestSession(
  guestSessionToken: string,
): Promise<{ended: boolean; device_id: string}> {
  return callPublicOrGuestEdgeFunction<{ended: boolean; device_id: string}>('guest-device-hub', {
    method: 'POST',
    guestSessionToken,
    body: {action: 'end_guest_session'},
  });
}

export function revokeGuestDevice(
  guestSessionToken: string,
): Promise<{disconnected: boolean; revoked: boolean; device_id: string}> {
  return callPublicOrGuestEdgeFunction<{
    disconnected: boolean;
    revoked: boolean;
    device_id: string;
  }>('guest-device-hub', {
    method: 'POST',
    guestSessionToken,
    body: {action: 'revoke_device'},
  });
}

export function linkGuestDeviceToAccount(
  accessToken: string,
  params: {guestSessionToken?: string | null; claimToken?: string | null},
  clientOverride?: SupabaseClient | null,
): Promise<LinkDeviceResponse> {
  return callEdgeFunction<LinkDeviceResponse>('link-device-to-account', {
    method: 'POST',
    token: accessToken,
    body: {
      guest_session_token: params.guestSessionToken?.trim() || null,
      claim_token: params.claimToken?.trim() || null,
    },
    client: clientOverride,
  });
}

export function createCloudPairingCode(
  accessToken: string,
  deviceLabel?: string,
  clientOverride?: SupabaseClient | null,
): Promise<CloudPairingCodeResponse> {
  return callEdgeFunction<CloudPairingCodeResponse>('create-device-pairing', {
    method: 'POST',
    token: accessToken,
    body: {
      device_label: deviceLabel?.trim() || null,
    },
    client: clientOverride,
  });
}

export function disconnectCloudDevice(
  accessToken: string,
  deviceId: string,
  clientOverride?: SupabaseClient | null,
): Promise<{disconnected: boolean; revoked: boolean; device_id: string}> {
  return callEdgeFunction<{disconnected: boolean; revoked: boolean; device_id: string}>(
    'agent-disconnect',
    {
      method: 'POST',
      token: accessToken,
      body: {device_id: deviceId, revoke: true},
      client: clientOverride,
    },
  );
}

export async function createCloudDiagnosisJob(
  params: {
    deviceId: string;
    categoryId?: string | null;
    symptomIds?: string[];
  },
  clientOverride?: SupabaseClient | null,
): Promise<DiagnosisJob> {
  const client = requireClient(clientOverride);
  const {data: sessionData} = await client.auth.getSession();
  const userId = sessionData.session?.user?.id;
  if (!userId) {
    throw new ApiError('Masuk akun Supabase terlebih dahulu untuk mengirim job diagnosis.', 401);
  }

  const cleanSymptoms = Array.from(
    new Set(
      (params.symptomIds ?? [])
        .map((id) => id.trim().toUpperCase())
        .filter((id) => /^[GT]\d{2}$/.test(id)),
    ),
  ).slice(0, 15);

  const {data, error} = await client
    .from('diagnosis_jobs')
    .insert({
      user_id: userId,
      device_id: params.deviceId,
      category_id: params.categoryId?.trim() || null,
      requested_symptoms: cleanSymptoms,
      status: 'pending',
    })
    .select(
      'id, user_id, device_id, category_id, requested_symptoms, status, requested_at, claimed_at, started_at, completed_at, expires_at, result_id, error_code, error_message, created_at, updated_at',
    )
    .single();

  if (error || !data) {
    throw new ApiError(
      'Gagal membuat permintaan diagnosis cloud. Pastikan perangkat masih aktif dan tidak dicabut.',
      400,
    );
  }

  return data as unknown as DiagnosisJob;
}

export function cancelCloudDiagnosisJob(
  accessToken: string,
  jobId: string,
  clientOverride?: SupabaseClient | null,
): Promise<{cancelled: boolean; job: Pick<DiagnosisJob, 'id' | 'status' | 'completed_at'>}> {
  return callEdgeFunction<{
    cancelled: boolean;
    job: Pick<DiagnosisJob, 'id' | 'status' | 'completed_at'>;
  }>('cancel-diagnosis-job', {
    method: 'POST',
    token: accessToken,
    body: {job_id: jobId},
    client: clientOverride,
  });
}

export async function fetchCloudDiagnosisJobs(
  options: {deviceId?: string; limit?: number} = {},
  clientOverride?: SupabaseClient | null,
): Promise<DiagnosisJob[]> {
  const client = requireClient(clientOverride);
  const limit = Math.max(1, Math.min(options.limit ?? 20, 50));

  let query = client
    .from('diagnosis_jobs')
    .select(
      'id, user_id, device_id, category_id, requested_symptoms, status, requested_at, claimed_at, started_at, completed_at, expires_at, result_id, error_code, error_message, created_at, updated_at',
    )
    .order('requested_at', {ascending: false})
    .limit(limit);

  if (options.deviceId) {
    query = query.eq('device_id', options.deviceId);
  }

  const {data, error} = await query;
  if (error) {
    throw new ApiError('Gagal memuat daftar job diagnosis dari Supabase.', 400);
  }

  return (data ?? []) as unknown as DiagnosisJob[];
}

interface RawDeviceRow {
  id: string;
  user_id: string | null;
  device_name: string;
  operating_system: string;
  os_family: string;
  os_version: string;
  architecture: string;
  hostname: string;
  processor_name?: string | null;
  agent_version: string;
  device_status: string;
  claim_status?: string | null;
  is_online?: boolean;
  heartbeat_timeout_seconds?: number;
  paired_at?: string;
  claimed_at?: string | null;
  last_seen_at: string;
  last_sync_at: string | null;
  latest_telemetry?: HardwareSnapshot | null;
  latest_telemetry_at?: string | null;
  revoked_at: string | null;
  created_at: string;
}

function mapDeviceRow(row: RawDeviceRow, diagCountMap?: Map<string, number>): CloudDevice {
  const isOnlineFlag = Boolean(row.is_online);
  const timeoutSec = Number(row.heartbeat_timeout_seconds ?? 60) || 60;
  const mapped: CloudDevice = {
    id: row.id,
    user_id: row.user_id ?? '',
    device_name: row.device_name,
    os_family: row.os_family,
    os_name: row.operating_system,
    os_version: row.os_version,
    architecture: row.architecture,
    hostname: row.hostname,
    processor_name: row.processor_name ?? null,
    agent_version: row.agent_version,
    status: row.device_status,
    claim_status: row.claim_status ?? 'account_linked',
    is_online: isOnlineFlag,
    effective_online: false,
    heartbeat_timeout_seconds: timeoutSec,
    paired_at: row.paired_at ?? row.created_at,
    claimed_at: row.claimed_at ?? null,
    last_seen_at: row.last_seen_at,
    last_sync_at: row.last_sync_at,
    latest_telemetry: row.latest_telemetry ?? null,
    latest_telemetry_at: row.latest_telemetry_at ?? null,
    revoked_at: row.revoked_at,
    diagnoses_count: diagCountMap?.get(row.id) ?? 0,
  };
  mapped.effective_online = isDeviceOnline(mapped);
  return mapped;
}

export async function fetchCloudDevices(
  _accessToken?: string,
  clientOverride?: SupabaseClient | null,
): Promise<CloudDevice[]> {
  const client = requireClient(clientOverride);
  const [{data: devices, error: devErr}, {data: diagDeviceIds}] = await Promise.all([
    client
      .from('devices')
      .select(
        'id, user_id, device_name, operating_system, os_family, os_version, architecture, hostname, processor_name, agent_version, device_status, claim_status, is_online, heartbeat_timeout_seconds, paired_at, claimed_at, last_seen_at, last_sync_at, latest_telemetry, latest_telemetry_at, revoked_at, created_at',
      )
      .order('created_at', {ascending: false}),
    client.from('diagnoses').select('device_id').not('device_id', 'is', null),
  ]);

  if (devErr) {
    throw new ApiError('Gagal memuat daftar perangkat dari Supabase.', 400);
  }

  const counts = new Map<string, number>();
  for (const row of diagDeviceIds ?? []) {
    const devId = (row as {device_id?: string | null}).device_id;
    if (devId) {
      counts.set(devId, (counts.get(devId) ?? 0) + 1);
    }
  }

  return (devices as RawDeviceRow[]).map((row) => mapDeviceRow(row, counts));
}

export async function fetchCloudSyncStatus(
  accessToken?: string,
  clientOverride?: SupabaseClient | null,
): Promise<CloudSyncStatusResponse> {
  const client = requireClient(clientOverride);
  const [devices, countRes] = await Promise.all([
    fetchCloudDevices(accessToken, client),
    client.from('diagnoses').select('id', {count: 'exact', head: true}),
  ]);

  const activeDevices = devices.filter((dev) => dev.status !== 'revoked').length;
  const onlineDevices = devices.filter((dev) => dev.effective_online).length;
  const lastSyncedAt =
    devices
      .map((dev) => dev.last_sync_at)
      .filter((ts): ts is string => typeof ts === 'string' && ts.length > 0)
      .sort()
      .at(-1) ?? null;

  return {
    scope: 'user',
    total_devices: devices.length,
    active_devices: activeDevices,
    online_devices: onlineDevices,
    total_synced_diagnoses: countRes.count ?? 0,
    last_synced_at: lastSyncedAt,
    devices,
  };
}

interface RawDiagnosisHeader {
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
  risk_level?: RiskLevel | null;
  detected_facts?: DetectedFact[] | null;
  recommendations?: RecommendationItem[] | null;
  engine_version?: string | null;
  engine_source?: string | null;
  collected_facts: string[] | null;
  evidence: EvidenceItem[] | null;
  unsupported_sensors: string[] | null;
  telemetry_snapshot: HardwareSnapshot | null;
  inference_trace: string[] | null;
  diagnosed_at: string;
  synced_at: string | null;
  created_at: string;
  devices?: {
    device_name?: string;
    operating_system?: string;
    hostname?: string;
  } | null;
  diagnosis_symptoms?: Array<{
    symptom_code: string;
    symptom_name: string;
    description: string | null;
    is_unknown: boolean;
  }>;
  diagnosis_results?: Array<{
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
    matched_symptoms: SymptomRef[];
    missing_symptoms: SymptomRef[];
    reason: string;
    derived_fact: string;
    rank_order: number;
  }>;
}

export async function fetchCloudDiagnoses(
  _accessToken?: string,
  options: {deviceId?: string; sourceType?: string; limit?: number} = {},
  clientOverride?: SupabaseClient | null,
): Promise<CloudDiagnosisSummary[]> {
  const client = requireClient(clientOverride);
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));

  let query = client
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
      engine_version,
      engine_source,
      diagnosed_at,
      synced_at,
      created_at,
      devices ( device_name, operating_system, hostname ),
      diagnosis_symptoms ( symptom_code, symptom_name, description, is_unknown ),
      diagnosis_results ( rule_code, rank_order )
      `,
    )
    .order('diagnosed_at', {ascending: false})
    .limit(limit);

  if (options.deviceId) {
    query = query.eq('device_id', options.deviceId);
  }
  if (options.sourceType) {
    query = query.eq('source_type', options.sourceType);
  }

  const {data, error} = await query;
  if (error) {
    throw new ApiError('Gagal mengambil daftar diagnosis dari database Supabase.', 400);
  }

  return ((data ?? []) as unknown as RawDiagnosisHeader[]).map((row) => {
    const validSymptoms = (row.diagnosis_symptoms ?? []).filter((s) => !s.is_unknown);
    const orderedRules = [...(row.diagnosis_results ?? [])].sort(
      (a, b) => (a.rank_order ?? 0) - (b.rank_order ?? 0),
    );
    const ruleIds = orderedRules.map((r) => r.rule_code);

    return {
      id: row.id,
      device_id: row.device_id ?? '',
      device_name:
        row.devices?.device_name ??
        (row.source_type === 'manual' ? 'Diagnosis Manual Web' : 'Perangkat Lokal'),
      device_os_name: row.devices?.operating_system ?? '-',
      hostname: row.devices?.hostname ?? '-',
      category_id: row.category_id,
      source_type: row.source_type,
      status: row.diagnosis_status,
      risk_level: row.risk_level ?? null,
      engine_version: row.engine_version ?? null,
      engine_source: row.engine_source ?? null,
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
}

export async function fetchCloudDiagnosisDetail(
  _accessToken: string | undefined,
  diagnosisId: string,
  clientOverride?: SupabaseClient | null,
): Promise<CloudDiagnosisDetail> {
  const client = requireClient(clientOverride);
  const {data, error} = await client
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
      collected_facts,
      evidence,
      unsupported_sensors,
      telemetry_snapshot,
      inference_trace,
      diagnosed_at,
      synced_at,
      created_at,
      devices ( device_name, operating_system, hostname ),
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
    .maybeSingle();

  if (error || !data) {
    throw new ApiError('Detail diagnosis tidak ditemukan atau tidak dimiliki akun ini.', 404);
  }

  const row = data as unknown as RawDiagnosisHeader;
  const allSymptoms = row.diagnosis_symptoms ?? [];
  const validSymptoms: SymptomRef[] = allSymptoms
    .filter((s) => !s.is_unknown)
    .map((s) => ({id: s.symptom_code, label: s.symptom_name, description: s.description}));
  const unknownSymptoms = allSymptoms.filter((s) => s.is_unknown).map((s) => s.symptom_code);

  const orderedResults = [...(row.diagnosis_results ?? [])].sort(
    (a, b) => (a.rank_order ?? 0) - (b.rank_order ?? 0),
  );
  const matchedRules: MatchedRule[] = orderedResults.map((r) => ({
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

  return {
    id: row.id,
    diagnosis_id: row.id,
    device_id: row.device_id ?? '',
    device_name:
      row.devices?.device_name ??
      (row.source_type === 'manual' ? 'Diagnosis Manual Web' : 'Perangkat Lokal'),
    device_os_name: row.devices?.operating_system ?? '-',
    hostname: row.devices?.hostname ?? '-',
    category_id: row.category_id,
    source_type: row.source_type,
    status: row.diagnosis_status,
    risk_level: row.risk_level ?? null,
    engine_version: row.engine_version ?? null,
    engine_source: row.engine_source ?? null,
    agent_version: row.agent_version,
    knowledge_base_version: row.knowledge_base_version,
    symptom_count: validSymptoms.length,
    selected_symptoms: validSymptoms,
    unknown_symptoms: unknownSymptoms,
    collected_facts: row.collected_facts ?? [],
    detected_facts: row.detected_facts ?? [],
    recommendations: row.recommendations ?? [],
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
  };
}

export async function saveWebDiagnosisToSupabase(
  params: {
    result: DiagnosisResponse;
    knowledgeBaseVersion?: string;
  },
  clientOverride?: SupabaseClient | null,
): Promise<{id: string; created_at: string} | null> {
  const client = clientOverride ?? getSupabaseClient();
  if (!client) return null;

  const {data: sessionData} = await client.auth.getSession();
  const userId = sessionData.session?.user?.id;
  if (!userId) return null;

  const {result, knowledgeBaseVersion = '2026.12.1'} = params;

  const diagnosisId =
    result.diagnosis_id && /^[0-9a-fA-F-]{36}$/.test(result.diagnosis_id)
      ? result.diagnosis_id
      : crypto.randomUUID();
  const nowIso = result.created_at ?? new Date().toISOString();
  const topRule = result.matched_rules[0] ?? null;

  const {error: insertErr} = await client.from('diagnoses').insert({
    id: diagnosisId,
    user_id: userId,
    device_id: null,
    job_id: null,
    idempotency_key: diagnosisId,
    category_id: result.category_id,
    source_type: 'manual',
    diagnosis_status: result.status,
    diagnosis_summary: result.summary_message,
    confidence_score: topRule ? topRule.match_percentage : 0,
    top_conclusion: topRule ? topRule.title : null,
    agent_version: null,
    knowledge_base_version: knowledgeBaseVersion,
    collected_facts: result.collected_facts ?? result.selected_symptoms.map((s) => s.id),
    evidence: result.evidence ?? [],
    unsupported_sensors: result.unsupported_sensors ?? [],
    telemetry_snapshot: null,
    inference_trace: result.inference_trace,
    diagnosed_at: nowIso,
    synced_at: nowIso,
  });

  if (insertErr) {
    throw new ApiError('Gagal menyimpan riwayat diagnosis ke database Supabase.', 400);
  }

  const symptomRows = [
    ...result.selected_symptoms.map((s) => ({
      diagnosis_id: diagnosisId,
      symptom_code: s.id,
      symptom_name: s.label,
      description: s.description ?? null,
      detected_value: null,
      is_unknown: false,
    })),
    ...result.unknown_symptoms.map((code) => ({
      diagnosis_id: diagnosisId,
      symptom_code: code,
      symptom_name: code,
      description: null,
      detected_value: null,
      is_unknown: true,
    })),
  ];

  if (symptomRows.length > 0) {
    await client.from('diagnosis_symptoms').insert(symptomRows);
  }

  if (result.matched_rules.length > 0) {
    const resultRows = result.matched_rules.map((r, index) => ({
      diagnosis_id: diagnosisId,
      rule_code: r.rule_id,
      title: r.title,
      category_id: r.category_id,
      category_name: r.category_name,
      suspected_cause: r.conclusion,
      recommendation: r.solutions[0] ?? r.reason,
      solutions: r.solutions,
      priority: r.severity,
      match_type: r.match_type,
      match_label: r.match_label,
      match_percentage: r.match_percentage,
      matched_count: r.matched_count,
      total_conditions: r.total_conditions,
      matched_symptoms: r.matched_symptoms,
      missing_symptoms: r.missing_symptoms,
      reason: r.reason,
      derived_fact: r.derived_fact,
      rank_order: index,
    }));
    await client.from('diagnosis_results').insert(resultRows);
  }

  return {id: diagnosisId, created_at: nowIso};
}

export async function deleteCloudDiagnosis(
  diagnosisId: string,
  clientOverride?: SupabaseClient | null,
): Promise<void> {
  const client = requireClient(clientOverride);
  const {error} = await client.from('diagnoses').delete().eq('id', diagnosisId);
  if (error) {
    throw new ApiError('Gagal menghapus catatan diagnosis dari Supabase.', 400);
  }
}
