import {useCallback, useEffect, useState} from 'react';
import {DiagnosisResultView} from '../components/DiagnosisResultView';
import {ApiError, deleteHistoryRecord, fetchHistory, fetchHistoryDetail} from '../services/api';
import {
  deleteCloudDiagnosis,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  fetchGuestDashboardStatus,
  fetchGuestDiagnosisDetail,
} from '../services/cloudApi';
import {subscribeCloudUpdates} from '../services/realtimeClient';
import type {
  CloudDiagnosisSummary,
  CloudUser,
  DiagnosisResponse,
  GuestSessionInfo,
  HistoryRecordDetail,
  HistorySummaryItem,
} from '../types/fixit';

interface HistoryPageProps {
  onStartDiagnosis: () => void;
  onOpenTools: () => void;
  cloudUser?: CloudUser | null;
  cloudAccessToken?: string | null;
  guestSession?: GuestSessionInfo | null;
  onClearGuestSession?: () => void;
  onOpenAgentHub?: () => void;
}

function formatDateTimeId(isoString: string): string {
  try {
    const date = new Date(isoString);
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return isoString;
  }
}

export function HistoryPage({
  onStartDiagnosis,
  onOpenTools,
  cloudUser = null,
  cloudAccessToken = null,
  guestSession = null,
  onClearGuestSession,
  onOpenAgentHub,
}: HistoryPageProps) {
  const hasCloudOrGuest = Boolean(cloudAccessToken || guestSession);
  const [activeTab, setActiveTab] = useState<'local' | 'cloud'>(
    hasCloudOrGuest ? 'cloud' : 'local',
  );
  const [items, setItems] = useState<HistorySummaryItem[]>([]);
  const [cloudItems, setCloudItems] = useState<CloudDiagnosisSummary[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedDetail, setSelectedDetail] = useState<HistoryRecordDetail | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (activeTab === 'cloud' && cloudAccessToken) {
        const cloudList = await fetchCloudDiagnoses(cloudAccessToken, {limit: 30});
        setCloudItems(cloudList);
      } else if (activeTab === 'cloud' && guestSession) {
        const guestStatus = await fetchGuestDashboardStatus(guestSession.guest_session_token);
        setCloudItems(guestStatus.diagnoses);
      } else {
        const data = await fetchHistory(30);
        setItems(data);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && guestSession && !cloudAccessToken) {
        onClearGuestSession?.();
      }
      setError(
        err instanceof ApiError
          ? err.message
          : 'Gagal mengambil riwayat diagnosis dari basis data.',
      );
    } finally {
      setLoading(false);
    }
  }, [activeTab, cloudAccessToken, guestSession, onClearGuestSession]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (activeTab !== 'cloud' || (!cloudAccessToken && !guestSession)) return;
    return subscribeCloudUpdates({
      enabled: true,
      guestRealtimeTopic: !cloudAccessToken ? guestSession?.realtime_topic : null,
      onUpdate: () => {
        if (cloudAccessToken) {
          void fetchCloudDiagnoses(cloudAccessToken, {limit: 30})
            .then(setCloudItems)
            .catch(() => {});
        } else if (guestSession) {
          void fetchGuestDashboardStatus(guestSession.guest_session_token)
            .then((res) => setCloudItems(res.diagnoses))
            .catch(() => {});
        }
      },
      pollIntervalMs: 5000,
    });
  }, [activeTab, cloudAccessToken, guestSession]);

  const handleViewDetail = async (recordId: string) => {
    setLoadingDetailId(recordId);
    setActionError(null);
    try {
      if (activeTab === 'cloud' && (cloudAccessToken || guestSession)) {
        const detail = cloudAccessToken
          ? await fetchCloudDiagnosisDetail(cloudAccessToken, recordId)
          : await fetchGuestDiagnosisDetail(guestSession!.guest_session_token, recordId);
        setSelectedDetail({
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
        });
      } else {
        const detail = await fetchHistoryDetail(recordId);
        setSelectedDetail(detail);
      }
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.message : 'Gagal memuat detail riwayat diagnosis.',
      );
    } finally {
      setLoadingDetailId(null);
    }
  };

  const handleDelete = async (recordId: string) => {
    setDeletingId(recordId);
    setActionError(null);
    try {
      if (activeTab === 'cloud' && cloudAccessToken) {
        await deleteCloudDiagnosis(recordId);
        setCloudItems((prev) => prev.filter((item) => item.id !== recordId));
      } else {
        await deleteHistoryRecord(recordId);
        setItems((prev) => prev.filter((item) => item.id !== recordId));
      }
      if (selectedDetail?.id === recordId) {
        setSelectedDetail(null);
      }
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Gagal menghapus riwayat diagnosis.');
    } finally {
      setDeletingId(null);
    }
  };

  if (selectedDetail) {
    const asDiagnosisResponse: DiagnosisResponse = {
      diagnosis_id: selectedDetail.id,
      timestamp: selectedDetail.created_at,
      history_id: selectedDetail.id,
      created_at: selectedDetail.created_at,
      source_type: selectedDetail.source_type,
      status:
        selectedDetail.status === 'full_match' ||
        selectedDetail.status === 'partial_match' ||
        selectedDetail.status === 'no_match' ||
        selectedDetail.status === 'no_valid_symptoms'
          ? selectedDetail.status
          : 'no_match',
      category_id: selectedDetail.category_id,
      selected_symptoms: selectedDetail.selected_symptoms,
      unknown_symptoms: selectedDetail.unknown_symptoms,
      evidence: selectedDetail.evidence,
      unsupported_sensors: selectedDetail.unsupported_sensors,
      matched_rules: selectedDetail.matched_rules,
      inference_trace: selectedDetail.inference_trace,
      formula_explanation:
        'Tingkat kecocokan dihitung dengan rumus: (Jumlah gejala/fakta yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%.',
      summary_message: selectedDetail.summary_message,
    };

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#263859] pb-4">
          <div>
            <p className="font-mono-tabular text-xs text-[#94A3B8]">
              Arsip Riwayat ·{' '}
              {selectedDetail.source_type === 'local_agent' ||
              selectedDetail.source_type === 'telemetry'
                ? 'Diagnosis Agent PC (Cloud)'
                : 'Input Manual'}{' '}
              {formatDateTimeId(selectedDetail.created_at)}
            </p>
            <h1 className="mt-1 text-2xl font-bold text-[#F8FAFC]">Detail Riwayat Diagnosis</h1>
          </div>
          <button
            type="button"
            onClick={() => setSelectedDetail(null)}
            className="inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#111C33] px-4 py-2 text-sm font-medium text-[#F1F5F9] hover:border-[#22D3EE]"
          >
            Kembali ke Daftar Riwayat
          </button>
        </div>

        <DiagnosisResultView
          result={asDiagnosisResponse}
          onResetDiagnosis={onStartDiagnosis}
          onOpenTools={onOpenTools}
        />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#263859] pb-6">
        <div>
          <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
            {activeTab === 'cloud'
              ? cloudAccessToken
                ? `Supabase PostgreSQL & Realtime${cloudUser ? ` · ${cloudUser.email}` : ''}`
                : guestSession
                  ? `Mode Tamu · Perangkat ${guestSession.device_name}`
                  : 'Riwayat Cloud Agent'
              : cloudAccessToken
                ? `Riwayat Akun Supabase${cloudUser ? ` · ${cloudUser.email}` : ''}`
                : 'Riwayat Browser Lokal (Diagnosis Manual)'}
          </p>
          <h1 className="mt-2 text-2xl font-bold text-[#F8FAFC] sm:text-3xl">Riwayat Diagnosis</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[#CBD5E1]">
            Daftar sesi diagnosis manual maupun hasil pemindaian otomatis dari FixIt Diagnostic
            Agent pada komputer Anda.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                setActiveTab('local');
                setSelectedDetail(null);
              }}
              className={`min-h-[38px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                activeTab === 'local'
                  ? 'bg-[#06B6D4] text-[#04121E]'
                  : 'border border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#22D3EE]'
              }`}
            >
              Riwayat Diagnosis Manual
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('cloud');
                setSelectedDetail(null);
              }}
              className={`min-h-[38px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                activeTab === 'cloud'
                  ? 'bg-[#06B6D4] text-[#04121E]'
                  : 'border border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#22D3EE]'
              }`}
            >
              Riwayat Cloud Agent
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadHistory()}
          className="inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#111C33] px-4 py-2 text-sm font-medium text-[#E2E8F0] whitespace-nowrap shrink-0 hover:border-[#22D3EE]"
        >
          Segarkan Daftar
        </button>
      </div>

      {actionError ? (
        <div
          role="alert"
          className="rounded-lg border border-[#FB7185]/50 bg-[#111C33] px-4 py-3 text-sm text-[#FB7185]"
        >
          {actionError}
        </div>
      ) : null}

      {activeTab === 'cloud' && !cloudAccessToken && !guestSession ? (
        <div className="rounded-xl border border-[#263859] bg-[#111C33] p-8 text-center">
          <h2 className="text-lg font-bold text-[#F8FAFC]">
            Jalankan Agent PC atau Masuk Akun untuk Riwayat Cloud
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-[#94A3B8]">
            Unduh dan buka <code className="text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code> agar
            riwayat perangkat ini tampil otomatis dalam Mode Tamu, atau masuk akun untuk riwayat
            lintas perangkat.
          </p>
          {onOpenAgentHub ? (
            <button
              type="button"
              onClick={onOpenAgentHub}
              className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#06B6D4] px-5 py-2.5 text-sm font-semibold text-[#04121E] hover:bg-[#22D3EE]"
            >
              Buka Hub Agent PC
            </button>
          ) : null}
        </div>
      ) : loading ? (
        <div className="space-y-3" aria-busy="true">
          {Array.from({length: 4}).map((_, idx) => (
            <div
              key={`hist-skel-${idx}`}
              className="h-24 animate-pulse rounded-xl border border-[#263859] bg-[#111C33]"
            />
          ))}
        </div>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-[#FB7185]/40 bg-[#111C33] p-6">
          <p className="text-sm font-semibold text-[#FB7185]">Gagal memuat riwayat diagnosis</p>
          <p className="mt-1 text-sm text-[#CBD5E1]">{error}</p>
          <button
            type="button"
            onClick={() => void loadHistory()}
            className="mt-4 inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-sm font-medium text-[#F8FAFC] hover:border-[#22D3EE]"
          >
            Coba Lagi
          </button>
        </div>
      ) : activeTab === 'cloud' ? (
        cloudItems.length === 0 ? (
          <div className="rounded-xl border border-[#263859] bg-[#111C33] p-8 text-center">
            <h2 className="text-lg font-bold text-[#F8FAFC]">Belum Ada Diagnosis Cloud</h2>
            <p className="mx-auto mt-2 max-w-md text-sm text-[#94A3B8]">
              Jalankan diagnosis pada aplikasi FixIt Diagnostic Agent (.exe) untuk melihat hasilnya
              tersinkron otomatis di sini.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {cloudItems.map((item) => (
              <article
                key={item.id}
                className="flex flex-col justify-between gap-4 rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
                    <span>{formatDateTimeId(item.diagnosed_at)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#14B8A6]">{item.device_name}</span>
                    {item.knowledge_base_version ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>KB v{item.knowledge_base_version}</span>
                      </>
                    ) : null}
                    {item.highest_match_pct > 0 ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#22D3EE]">
                          {item.highest_match_pct.toFixed(1)}%
                        </span>
                      </>
                    ) : null}
                  </div>
                  <h2 className="mt-1.5 text-base font-bold text-[#F8FAFC]">
                    {item.top_conclusion ?? 'Tidak Ada Aturan Cocok'}
                  </h2>
                  <p className="mt-1 line-clamp-2 text-sm text-[#CBD5E1]">{item.summary_message}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={loadingDetailId === item.id}
                    onClick={() => void handleViewDetail(item.id)}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-semibold text-[#22D3EE] whitespace-nowrap shrink-0 hover:border-[#22D3EE] disabled:opacity-50"
                  >
                    {loadingDetailId === item.id ? 'Memuat...' : 'Lihat Detail'}
                  </button>
                  {cloudAccessToken ? (
                    <button
                      type="button"
                      disabled={deletingId === item.id}
                      onClick={() => void handleDelete(item.id)}
                      aria-label={`Hapus riwayat ${item.top_conclusion ?? item.id}`}
                      className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] whitespace-nowrap shrink-0 hover:border-[#FB7185] hover:text-[#FB7185] disabled:opacity-50"
                    >
                      {deletingId === item.id ? 'Menghapus...' : 'Hapus'}
                    </button>
                  ) : null}
                </div>
              </article>
            ))}
          </div>
        )
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-[#263859] bg-[#111C33] p-8 text-center">
          <h2 className="text-lg font-bold text-[#F8FAFC]">Belum Ada Riwayat Diagnosis</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-[#94A3B8]">
            Jalankan diagnosis pertama Anda untuk melihat catatan gejala, aturan yang terpenuhi, dan
            rekomendasi perbaikannya di halaman ini.
          </p>
          <button
            type="button"
            onClick={onStartDiagnosis}
            className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#06B6D4] px-5 py-2.5 text-sm font-semibold text-[#04121E] hover:bg-[#22D3EE]"
          >
            Mulai Diagnosis Pertama
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {items.map((item) => (
            <article
              key={item.id}
              className="flex flex-col justify-between gap-4 rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:flex-row sm:items-center"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
                  <span>{formatDateTimeId(item.created_at)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-[#14B8A6]">
                    {item.source_type === 'local_agent' || item.source_type === 'telemetry'
                      ? 'Agent PC (Cloud)'
                      : 'Input Manual'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{item.symptom_count} fakta/gejala</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {item.matched_rule_ids.length > 0
                      ? `Aturan ${item.matched_rule_ids.join(', ')}`
                      : 'Tidak ada aturan cocok'}
                  </span>
                  {item.highest_match_pct > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-semibold text-[#22D3EE]">
                        {item.highest_match_pct.toFixed(1)}%
                      </span>
                    </>
                  ) : null}
                </div>
                <h2 className="mt-1.5 text-base font-bold text-[#F8FAFC]">
                  {item.top_conclusion ?? 'Tidak Ada Aturan Cocok'}
                </h2>
                <p className="mt-1 line-clamp-2 text-sm text-[#CBD5E1]">{item.summary_message}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={loadingDetailId === item.id}
                  onClick={() => void handleViewDetail(item.id)}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-semibold text-[#22D3EE] whitespace-nowrap shrink-0 hover:border-[#22D3EE] disabled:opacity-50"
                >
                  {loadingDetailId === item.id ? 'Memuat...' : 'Lihat Detail'}
                </button>
                <button
                  type="button"
                  disabled={deletingId === item.id}
                  onClick={() => void handleDelete(item.id)}
                  aria-label={`Hapus riwayat ${item.top_conclusion ?? item.id}`}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] whitespace-nowrap shrink-0 hover:border-[#FB7185] hover:text-[#FB7185] disabled:opacity-50"
                >
                  {deletingId === item.id ? 'Menghapus...' : 'Hapus'}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
