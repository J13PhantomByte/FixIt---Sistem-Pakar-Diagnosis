import {
  CATEGORIES,
  DIAGNOSTIC_TOOLS,
  KNOWLEDGE_BASE_VERSION,
  RULES,
  SYMPTOMS,
} from '../data/knowledgeBase';
import {diagnoseTelemetrySnapshot, runForwardChaining} from '../engine/forwardChaining';
import {getEdgeFunctionsBaseUrl, getSupabaseClient, getSupabaseConfig} from '../lib/supabase';
import type {
  AgentReleaseInfo,
  Category,
  DiagnosisResponse,
  DiagnosticTool,
  HardwareSnapshot,
  HistoryRecordDetail,
  HistorySummaryItem,
  OsFamily,
  RuleOverview,
  Symptom,
} from '../types/fixit';
import {
  deleteCloudDiagnosis,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  saveWebDiagnosisToSupabase,
} from './cloudApi';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const GUEST_HISTORY_KEY = 'fixit_guest_diagnosis_history_v1';
const REPO_URL = 'https://github.com/J13PhantomByte/FixIt---Sistem-Pakar-Diagnosis';
const RELEASES_PAGE_URL = `${REPO_URL}/releases`;
const FALLBACK_AGENT_VERSION = '1.1.0';

function readGuestHistoryRecords(): HistoryRecordDetail[] {
  if (typeof window === 'undefined' || !window.localStorage) {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(GUEST_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as HistoryRecordDetail[]) : [];
  } catch {
    return [];
  }
}

function writeGuestHistoryRecords(records: HistoryRecordDetail[]): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(GUEST_HISTORY_KEY, JSON.stringify(records.slice(0, 30)));
  } catch {
    // Abaikan jika kuota localStorage penuh
  }
}

function saveGuestDiagnosisRecord(
  result: DiagnosisResponse,
  sourceType: 'manual' | 'telemetry',
  telemetrySnapshot: HardwareSnapshot | null = null,
): {id: string; created_at: string} {
  const id =
    result.diagnosis_id ??
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `guest-${Date.now()}`);
  const createdAt = result.created_at ?? new Date().toISOString();
  const topRule = result.matched_rules[0] ?? null;

  const detail: HistoryRecordDetail = {
    id,
    category_id: result.category_id,
    source_type: sourceType,
    status: result.status,
    selected_symptoms: result.selected_symptoms,
    unknown_symptoms: result.unknown_symptoms,
    matched_rules: result.matched_rules,
    inference_trace: result.inference_trace,
    evidence: result.evidence,
    unsupported_sensors: result.unsupported_sensors,
    telemetry_snapshot: telemetrySnapshot,
    summary_message: result.summary_message,
    top_conclusion: topRule ? topRule.title : null,
    highest_match_pct: topRule ? topRule.match_percentage : 0,
    created_at: createdAt,
  };

  const existing = readGuestHistoryRecords().filter((item) => item.id !== id);
  writeGuestHistoryRecords([detail, ...existing]);
  return {id, created_at: createdAt};
}

export function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function fetchCategories(): Promise<Category[]> {
  return [...CATEGORIES];
}

export async function fetchSymptoms(categoryId?: string | null): Promise<Symptom[]> {
  if (!categoryId) {
    return [...SYMPTOMS];
  }
  return SYMPTOMS.filter((s) => s.category_ids.includes(categoryId));
}

export async function fetchRulesOverview(): Promise<RuleOverview[]> {
  return RULES.map((rule) => ({
    id: rule.id,
    title: rule.title,
    category_id: rule.category_id,
    condition_ids: [...rule.conditions],
    severity: rule.severity,
  }));
}

export async function fetchDiagnosticTools(osFamily?: OsFamily): Promise<DiagnosticTool[]> {
  if (!osFamily) {
    return [...DIAGNOSTIC_TOOLS];
  }
  return DIAGNOSTIC_TOOLS.filter((t) => t.os_family === osFamily);
}

export async function runDiagnosis(params: {
  categoryId: string | null;
  symptomIds: string[];
  saveHistory: boolean;
}): Promise<DiagnosisResponse> {
  if (params.symptomIds.length === 0) {
    throw new ApiError('Minimal pilih satu gejala untuk memulai diagnosis.', 422);
  }
  if (params.symptomIds.length > 15) {
    throw new ApiError('Maksimal 15 gejala per permintaan diagnosis.', 400);
  }

  const result = runForwardChaining(params.symptomIds, params.categoryId);

  if (params.saveHistory && result.status !== 'no_valid_symptoms') {
    const client = getSupabaseClient();
    const savedCloud = client
      ? await saveWebDiagnosisToSupabase({
          result,
          sourceType: 'manual',
          knowledgeBaseVersion: KNOWLEDGE_BASE_VERSION,
        }).catch(() => null)
      : null;

    if (savedCloud) {
      result.history_id = savedCloud.id;
      result.diagnosis_id = savedCloud.id;
      result.created_at = savedCloud.created_at;
    } else {
      const savedGuest = saveGuestDiagnosisRecord(result, 'manual', null);
      result.history_id = savedGuest.id;
      result.diagnosis_id = savedGuest.id;
      result.created_at = savedGuest.created_at;
    }
  }

  return result;
}

export async function diagnoseTelemetry(params: {
  consentGranted: boolean;
  saveHistory: boolean;
  telemetry: HardwareSnapshot;
}): Promise<DiagnosisResponse> {
  if (!params.consentGranted) {
    throw new ApiError('Persetujuan pengguna wajib diberikan sebelum memproses telemetri.', 422);
  }

  const result = diagnoseTelemetrySnapshot(params.telemetry);

  if (params.saveHistory) {
    const client = getSupabaseClient();
    const savedCloud = client
      ? await saveWebDiagnosisToSupabase({
          result,
          sourceType: 'telemetry',
          telemetrySnapshot: params.telemetry,
          knowledgeBaseVersion: KNOWLEDGE_BASE_VERSION,
        }).catch(() => null)
      : null;

    if (savedCloud) {
      result.history_id = savedCloud.id;
      result.created_at = savedCloud.created_at;
    } else {
      const savedGuest = saveGuestDiagnosisRecord(result, 'telemetry', params.telemetry);
      result.history_id = savedGuest.id;
      result.created_at = savedGuest.created_at;
    }
  }

  return result;
}

export async function fetchAgentReleases(_refresh = false): Promise<AgentReleaseInfo> {
  const cfg = getSupabaseConfig();
  const edgeBase = getEdgeFunctionsBaseUrl(cfg.url);

  if (edgeBase && cfg.publishableKey) {
    try {
      const resp = await fetch(`${edgeBase}/agent-releases`, {
        headers: {
          apikey: cfg.publishableKey,
          Accept: 'application/json',
        },
      });
      if (resp.ok) {
        return (await resp.json()) as AgentReleaseInfo;
      }
    } catch {
      // Lanjutkan ke pemeriksaan rilis publik GitHub secara langsung
    }
  }

  try {
    const ghResp = await fetch(
      'https://api.github.com/repos/J13PhantomByte/FixIt---Sistem-Pakar-Diagnosis/releases/latest',
      {headers: {Accept: 'application/vnd.github+json'}},
    );
    if (ghResp.ok) {
      const release = (await ghResp.json()) as {
        tag_name?: string;
        published_at?: string;
        assets?: Array<{name?: string; browser_download_url?: string; size?: number}>;
      };
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const installer = assets.find(
        (a) =>
          typeof a.name === 'string' &&
          a.name.toLowerCase().includes('setup') &&
          a.name.toLowerCase().endsWith('.exe') &&
          typeof a.browser_download_url === 'string' &&
          isSafeHttpsUrl(a.browser_download_url),
      );
      const portable = assets.find(
        (a) =>
          typeof a.name === 'string' &&
          !a.name.toLowerCase().includes('setup') &&
          a.name.toLowerCase().endsWith('.exe') &&
          typeof a.browser_download_url === 'string' &&
          isSafeHttpsUrl(a.browser_download_url),
      );
      const tagName = typeof release.tag_name === 'string' ? release.tag_name : null;
      const version = tagName ? tagName.replace(/^v/i, '') : FALLBACK_AGENT_VERSION;
      const published = Boolean(installer || portable);

      return {
        published,
        repo_url: REPO_URL,
        releases_page_url: RELEASES_PAGE_URL,
        version,
        tag_name: tagName,
        published_at: typeof release.published_at === 'string' ? release.published_at : null,
        windows_installer: installer
          ? {
              name: installer.name!,
              download_url: installer.browser_download_url!,
              size_bytes: typeof installer.size === 'number' ? installer.size : null,
            }
          : null,
        windows_portable: portable
          ? {
              name: portable.name!,
              download_url: portable.browser_download_url!,
              size_bytes: typeof portable.size === 'number' ? portable.size : null,
            }
          : null,
        linux_status: 'source_only',
        macos_status: 'source_only',
        status_message: published
          ? `Rilis resmi FixIt Diagnostic Agent ${tagName ?? `v${version}`} siap diunduh untuk Windows 64-bit.`
          : 'Rilis ditemukan, namun paket biner .exe belum tersedia pada aset rilis.',
      };
    }
  } catch {
    // Kembalikan status fallback aman tanpa melemparkan error jaringan ke UI
  }

  return {
    published: false,
    repo_url: REPO_URL,
    releases_page_url: RELEASES_PAGE_URL,
    version: FALLBACK_AGENT_VERSION,
    tag_name: null,
    published_at: null,
    windows_installer: null,
    windows_portable: null,
    linux_status: 'source_only',
    macos_status: 'source_only',
    status_message:
      'Berkas installer Windows (.exe) belum dipublikasikan di GitHub Releases atau pemeriksaan offline.',
  };
}

export async function fetchHistory(limit = 30): Promise<HistorySummaryItem[]> {
  const client = getSupabaseClient();
  if (client) {
    const {data: sessionData} = await client.auth.getSession();
    if (sessionData.session?.user) {
      const cloudItems = await fetchCloudDiagnoses(sessionData.session.access_token, {limit});
      return cloudItems.map((item) => ({
        id: item.id,
        category_id: item.category_id,
        source_type: item.source_type,
        status: item.status,
        symptom_count: item.symptom_count,
        selected_symptoms: item.selected_symptoms,
        matched_rule_count: item.matched_rule_count,
        matched_rule_ids: item.matched_rule_ids,
        top_conclusion: item.top_conclusion,
        highest_match_pct: item.highest_match_pct,
        summary_message: item.summary_message,
        created_at: item.diagnosed_at,
      }));
    }
  }

  return readGuestHistoryRecords()
    .slice(0, limit)
    .map((item) => ({
      id: item.id,
      category_id: item.category_id,
      source_type: item.source_type,
      status: item.status,
      symptom_count: item.selected_symptoms.length,
      selected_symptoms: item.selected_symptoms,
      matched_rule_count: item.matched_rules.length,
      matched_rule_ids: item.matched_rules.map((r) => r.rule_id),
      top_conclusion: item.top_conclusion,
      highest_match_pct: item.highest_match_pct,
      summary_message: item.summary_message,
      created_at: item.created_at,
    }));
}

export async function fetchHistoryDetail(recordId: string): Promise<HistoryRecordDetail> {
  const client = getSupabaseClient();
  if (client) {
    const {data: sessionData} = await client.auth.getSession();
    if (sessionData.session?.user) {
      const detail = await fetchCloudDiagnosisDetail(sessionData.session.access_token, recordId);
      return {
        id: detail.id,
        category_id: detail.category_id,
        source_type: detail.source_type,
        status: detail.status,
        selected_symptoms: detail.selected_symptoms,
        unknown_symptoms: detail.unknown_symptoms,
        matched_rules: detail.matched_rules,
        inference_trace: detail.inference_trace,
        evidence: detail.evidence,
        unsupported_sensors: detail.unsupported_sensors,
        telemetry_snapshot: detail.telemetry_snapshot,
        summary_message: detail.summary_message,
        top_conclusion: detail.top_conclusion,
        highest_match_pct: detail.highest_match_pct,
        created_at: detail.diagnosed_at,
      };
    }
  }

  const found = readGuestHistoryRecords().find((item) => item.id === recordId);
  if (!found) {
    throw new ApiError('Riwayat diagnosis tidak ditemukan.', 404);
  }
  return found;
}

export async function deleteHistoryRecord(recordId: string): Promise<void> {
  const client = getSupabaseClient();
  if (client) {
    const {data: sessionData} = await client.auth.getSession();
    if (sessionData.session?.user) {
      await deleteCloudDiagnosis(recordId);
      return;
    }
  }

  const updated = readGuestHistoryRecords().filter((item) => item.id !== recordId);
  writeGuestHistoryRecords(updated);
}
