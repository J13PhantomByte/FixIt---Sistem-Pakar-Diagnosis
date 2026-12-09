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

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) || '/api';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
      signal: controller.signal,
    });

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const detail =
        payload &&
        typeof payload === 'object' &&
        'detail' in payload &&
        typeof (payload as {detail: unknown}).detail === 'string'
          ? (payload as {detail: string}).detail
          : `Permintaan gagal dengan kode status ${response.status}.`;
      throw new ApiError(detail, response.status);
    }

    return payload as T;
  } catch (err) {
    if (err instanceof ApiError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(
        'Waktu koneksi ke server diagnosis habis. Pastikan backend Python berjalan.',
        408,
      );
    }
    throw new ApiError(
      'Tidak dapat terhubung ke layanan diagnosis backend. Periksa apakah server aktif.',
      0,
    );
  } finally {
    window.clearTimeout(timeout);
  }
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
  const data = await requestJson<{categories: Category[]}>('/categories');
  return data.categories;
}

export async function fetchSymptoms(categoryId?: string | null): Promise<Symptom[]> {
  const query = categoryId ? `?category_id=${encodeURIComponent(categoryId)}` : '';
  const data = await requestJson<{symptoms: Symptom[]}>(`/symptoms${query}`);
  return data.symptoms;
}

export async function fetchRulesOverview(): Promise<RuleOverview[]> {
  const data = await requestJson<{rules: RuleOverview[]}>('/rules/overview');
  return data.rules;
}

export async function runDiagnosis(params: {
  categoryId: string | null;
  symptomIds: string[];
  saveHistory: boolean;
}): Promise<DiagnosisResponse> {
  return requestJson<DiagnosisResponse>('/diagnose', {
    method: 'POST',
    body: JSON.stringify({
      category_id: params.categoryId,
      symptom_ids: params.symptomIds,
      save_history: params.saveHistory,
    }),
  });
}

export async function diagnoseTelemetry(params: {
  consentGranted: boolean;
  saveHistory: boolean;
  telemetry: HardwareSnapshot;
}): Promise<DiagnosisResponse> {
  return requestJson<DiagnosisResponse>('/diagnose/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      consent_granted: params.consentGranted,
      save_history: params.saveHistory,
      telemetry: params.telemetry,
    }),
  });
}

export async function fetchAgentReleases(refresh = false): Promise<AgentReleaseInfo> {
  const qs = refresh ? '?refresh=true' : '';
  return requestJson<AgentReleaseInfo>(`/agent/releases${qs}`);
}

export async function fetchDiagnosticTools(osFamily?: OsFamily): Promise<DiagnosticTool[]> {
  const query = osFamily ? `?os_family=${encodeURIComponent(osFamily)}` : '';
  const data = await requestJson<{tools: DiagnosticTool[]}>(`/tools${query}`);
  return data.tools;
}

export async function fetchHistory(limit = 30): Promise<HistorySummaryItem[]> {
  const data = await requestJson<{items: HistorySummaryItem[]}>(`/history?limit=${limit}`);
  return data.items;
}

export async function fetchHistoryDetail(recordId: string): Promise<HistoryRecordDetail> {
  return requestJson<HistoryRecordDetail>(`/history/${encodeURIComponent(recordId)}`);
}

export async function deleteHistoryRecord(recordId: string): Promise<void> {
  await requestJson<{deleted: boolean}>(`/history/${encodeURIComponent(recordId)}`, {
    method: 'DELETE',
  });
}
