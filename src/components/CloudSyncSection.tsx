import {useCallback, useEffect, useRef, useState} from 'react';
import {
  createCloudPairingCode,
  disconnectCloudDevice,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  fetchCloudSyncStatus,
  loginCloudUser,
  logoutCloudUser,
  registerCloudUser,
} from '../services/cloudApi';
import {subscribeCloudUpdates, type RealtimeMode} from '../services/realtimeClient';
import type {
  CloudDevice,
  CloudDiagnosisDetail,
  CloudDiagnosisSummary,
  CloudPairingCodeResponse,
  CloudSyncStatusResponse,
  CloudUser,
  DiagnosisResponse,
} from '../types/fixit';
import {ApiError} from '../services/api';
import {DiagnosisResultView} from './DiagnosisResultView';

interface CloudSyncSectionProps {
  cloudUser: CloudUser | null;
  cloudAccessToken: string | null;
  onAuthenticated: (user: CloudUser, accessToken: string) => void;
  onLoggedOut: () => void;
  onOpenTools: () => void;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Belum pernah';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function CloudSyncSection({
  cloudUser,
  cloudAccessToken,
  onAuthenticated,
  onLoggedOut,
  onOpenTools,
}: CloudSyncSectionProps) {
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [syncStatus, setSyncStatus] = useState<CloudSyncStatusResponse | null>(null);
  const [devices, setDevices] = useState<CloudDevice[]>([]);
  const [diagnoses, setDiagnoses] = useState<CloudDiagnosisSummary[]>([]);
  const [selectedDeviceFilter, setSelectedDeviceFilter] = useState<string>('');
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [realtimeMode, setRealtimeMode] = useState<RealtimeMode>('polling');

  const [deviceLabelInput, setDeviceLabelInput] = useState('');
  const [pairingCodeInfo, setPairingCodeInfo] = useState<CloudPairingCodeResponse | null>(null);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<CloudDiagnosisDetail | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  const detailRef = useRef<HTMLDivElement | null>(null);

  const loadCloudData = useCallback(
    async (silent = false) => {
      if (!cloudAccessToken) return;
      if (!silent) {
        setDashboardLoading(true);
      }
      setDashboardError(null);
      try {
        const [statusRes, diagList] = await Promise.all([
          fetchCloudSyncStatus(cloudAccessToken),
          fetchCloudDiagnoses(cloudAccessToken, {
            deviceId: selectedDeviceFilter || undefined,
            limit: 25,
          }),
        ]);
        setSyncStatus(statusRes);
        setDevices(statusRes.devices);
        setDiagnoses(diagList);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onLoggedOut();
          return;
        }
        setDashboardError(
          err instanceof ApiError
            ? err.message
            : 'Gagal memuat status perangkat dan diagnosis cloud.',
        );
      } finally {
        if (!silent) {
          setDashboardLoading(false);
        }
      }
    },
    [cloudAccessToken, onLoggedOut, selectedDeviceFilter],
  );

  useEffect(() => {
    if (!cloudAccessToken) {
      setSyncStatus(null);
      setDevices([]);
      setDiagnoses([]);
      setSelectedDetail(null);
      setPairingCodeInfo(null);
      return;
    }
    void loadCloudData(false);
  }, [cloudAccessToken, loadCloudData]);

  useEffect(() => {
    if (!cloudAccessToken) return;
    return subscribeCloudUpdates({
      enabled: true,
      onUpdate: () => {
        void loadCloudData(true);
      },
      onModeChange: setRealtimeMode,
      pollIntervalMs: 5000,
    });
  }, [cloudAccessToken, loadCloudData]);

  const handleAuthSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res =
        authMode === 'register'
          ? await registerCloudUser({email, password, displayName})
          : await loginCloudUser({email, password});
      setPassword('');
      onAuthenticated(res.user, res.access_token);
    } catch (err) {
      setAuthError(
        err instanceof ApiError ? err.message : 'Autentikasi gagal. Periksa email dan kata sandi.',
      );
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogout = async () => {
    if (cloudAccessToken) {
      try {
        await logoutCloudUser(cloudAccessToken);
      } catch {
        // Bersihkan sesi lokal meskipun jaringan bermasalah
      }
    }
    onLoggedOut();
  };

  const handleGeneratePairingCode = async () => {
    if (!cloudAccessToken) return;
    setGeneratingCode(true);
    setDashboardError(null);
    setCopiedCmd(false);
    try {
      const code = await createCloudPairingCode(cloudAccessToken, deviceLabelInput);
      setPairingCodeInfo(code);
      setDeviceLabelInput('');
    } catch (err) {
      setDashboardError(
        err instanceof ApiError ? err.message : 'Gagal membuat kode pairing perangkat.',
      );
    } finally {
      setGeneratingCode(false);
    }
  };

  const handleDisconnectDevice = async (deviceId: string) => {
    if (!cloudAccessToken) return;
    setDisconnectingId(deviceId);
    setDashboardError(null);
    try {
      await disconnectCloudDevice(cloudAccessToken, deviceId);
      await loadCloudData(true);
    } catch (err) {
      setDashboardError(
        err instanceof ApiError ? err.message : 'Gagal memutus perangkat dari akun.',
      );
    } finally {
      setDisconnectingId(null);
    }
  };

  const handleViewDetail = async (diagnosisId: string) => {
    if (!cloudAccessToken) return;
    setLoadingDetailId(diagnosisId);
    setDashboardError(null);
    try {
      const detail = await fetchCloudDiagnosisDetail(cloudAccessToken, diagnosisId);
      setSelectedDetail(detail);
      window.setTimeout(() => {
        detailRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'});
      }, 50);
    } catch (err) {
      setDashboardError(
        err instanceof ApiError ? err.message : 'Gagal memuat detail diagnosis cloud.',
      );
    } finally {
      setLoadingDetailId(null);
    }
  };

  const cloudOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'https://fixit-ten-orcin.vercel.app';
  const pairCommand = pairingCodeInfo
    ? `FixIt-Diagnostic-Agent.exe --pair-cloud ${pairingCodeInfo.pairing_code} --cloud-url ${cloudOrigin}`
    : '';

  const handleCopyCommand = async () => {
    if (!pairCommand || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(pairCommand);
      setCopiedCmd(true);
    } catch {
      setCopiedCmd(false);
    }
  };

  if (!cloudUser || !cloudAccessToken) {
    return (
      <section
        aria-labelledby="cloud-sync-auth-heading"
        className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
      >
        <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
          <div className="space-y-3 lg:col-span-6">
            <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
              Diagnosis Lokal + Sinkronisasi Cloud HTTPS
            </p>
            <h2 id="cloud-sync-auth-heading" className="text-xl font-bold text-[#F8FAFC]">
              Dashboard Perangkat & Riwayat Cloud FixIt
            </h2>
            <p className="text-sm leading-relaxed text-[#CBD5E1]">
              Masuk ke akun FixIt untuk menghubungkan aplikasi desktop{' '}
              <code className="font-mono-tabular text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
              melalui kode pairing cloud. Agent menjalankan mesin Forward Chaining secara lokal
              (tetap bekerja saat offline) lalu mengirim hasil diagnosis ke akun Anda melalui HTTPS
              tanpa bergantung pada akses browser ke{' '}
              <code className="font-mono-tabular">127.0.0.1:47200</code>.
            </p>
            <ul className="space-y-1.5 text-xs text-[#94A3B8]">
              <li>• Kredensial perangkat disimpan terpisah & tidak dibagikan antar akun.</li>
              <li>• Diagnosis yang dijalankan saat offline otomatis tersinkron saat terhubung.</li>
              <li>• Pembaruan hasil tampil otomatis di dashboard tanpa unggah file manual.</li>
            </ul>
          </div>

          <div className="rounded-xl border border-[#263859] bg-[#0A1120] p-5 lg:col-span-6">
            <div className="flex gap-2 border-b border-[#263859] pb-3">
              <button
                type="button"
                onClick={() => {
                  setAuthMode('login');
                  setAuthError(null);
                }}
                className={`min-h-[38px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                  authMode === 'login'
                    ? 'bg-[#06B6D4] text-[#04121E]'
                    : 'border border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#22D3EE]'
                }`}
              >
                Masuk Akun
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('register');
                  setAuthError(null);
                }}
                className={`min-h-[38px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                  authMode === 'register'
                    ? 'bg-[#06B6D4] text-[#04121E]'
                    : 'border border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#22D3EE]'
                }`}
              >
                Daftar Akun Baru
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="mt-4 space-y-3.5">
              {authMode === 'register' ? (
                <div>
                  <label
                    htmlFor="cloud-name-input"
                    className="block text-xs font-medium text-[#CBD5E1]"
                  >
                    Nama Tampilan
                  </label>
                  <input
                    id="cloud-name-input"
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Contoh: Teknisi Lab PC"
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#22D3EE]"
                  />
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="cloud-email-input"
                  className="block text-xs font-medium text-[#CBD5E1]"
                >
                  Email
                </label>
                <input
                  id="cloud-email-input"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="nama@domain.com"
                  className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#22D3EE]"
                />
              </div>

              <div>
                <label
                  htmlFor="cloud-password-input"
                  className="block text-xs font-medium text-[#CBD5E1]"
                >
                  Kata Sandi {authMode === 'register' ? '(minimal 8 karakter)' : ''}
                </label>
                <input
                  id="cloud-password-input"
                  type="password"
                  required
                  minLength={authMode === 'register' ? 8 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#22D3EE]"
                />
              </div>

              {authError ? (
                <div
                  role="alert"
                  className="rounded-lg border border-[#FB7185]/50 bg-[#111C33] px-3.5 py-2.5 text-xs text-[#FB7185]"
                >
                  {authError}
                </div>
              ) : null}

              <button
                type="submit"
                disabled={authLoading}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-sm font-semibold text-[#04121E] transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
              >
                {authLoading
                  ? 'Memproses...'
                  : authMode === 'register'
                    ? 'Buat Akun & Buka Dashboard Cloud'
                    : 'Masuk ke Dashboard Cloud'}
              </button>
            </form>
          </div>
        </div>
      </section>
    );
  }

  const detailAsDiagnosisResponse: DiagnosisResponse | null = selectedDetail
    ? {
        diagnosis_id: selectedDetail.diagnosis_id,
        timestamp: selectedDetail.diagnosed_at,
        history_id: selectedDetail.id,
        created_at: selectedDetail.synced_at,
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
        collected_facts: selectedDetail.collected_facts,
        evidence: selectedDetail.evidence,
        unsupported_sensors: selectedDetail.unsupported_sensors,
        matched_rules: selectedDetail.matched_rules,
        inference_trace: selectedDetail.inference_trace,
        formula_explanation: selectedDetail.formula_explanation,
        summary_message: selectedDetail.summary_message,
      }
    : null;

  return (
    <section aria-labelledby="cloud-hub-heading" className="space-y-6">
      {/* Top Account & Sync Summary Bar */}
      <div className="rounded-xl border border-[#14B8A6]/40 bg-[#111C33] p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#263859] pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
              <span className="font-semibold text-[#34D399]">Akun Cloud Aktif</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#E2E8F0]">{cloudUser.display_name}</span>
              <span aria-hidden="true">({cloudUser.email})</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#22D3EE]">
                {realtimeMode === 'supabase_realtime'
                  ? 'Realtime WebSocket Aktif'
                  : 'Pembaruan Otomatis (5d)'}
              </span>
            </div>
            <h2 id="cloud-hub-heading" className="mt-2 text-xl font-bold text-[#F8FAFC]">
              Sinkronisasi Cloud & Manajemen Perangkat
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={dashboardLoading}
              onClick={() => void loadCloudData(false)}
              className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-semibold text-[#F1F5F9] hover:border-[#22D3EE] disabled:opacity-50"
            >
              {dashboardLoading ? 'Menyegarkan...' : 'Segarkan Cloud'}
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#FB7185] hover:text-[#FB7185]"
            >
              Keluar
            </button>
          </div>
        </div>

        {/* Metrics Summary */}
        <dl className="mt-4 grid gap-4 sm:grid-cols-3">
          <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
            <dt className="text-xs text-[#94A3B8]">Perangkat Aktif</dt>
            <dd className="mt-1 font-mono-tabular text-xl font-bold text-[#F8FAFC]">
              {syncStatus?.active_devices ?? 0}
              <span className="ml-1.5 text-xs font-normal text-[#94A3B8]">
                / {syncStatus?.total_devices ?? 0} terdaftar
              </span>
            </dd>
          </div>
          <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
            <dt className="text-xs text-[#94A3B8]">Diagnosis Tersinkronisasi</dt>
            <dd className="mt-1 font-mono-tabular text-xl font-bold text-[#22D3EE]">
              {syncStatus?.total_synced_diagnoses ?? 0}
            </dd>
          </div>
          <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
            <dt className="text-xs text-[#94A3B8]">Sinkronisasi Terakhir</dt>
            <dd className="mt-1 font-mono-tabular text-sm font-semibold text-[#E2E8F0]">
              {formatDateTime(syncStatus?.last_synced_at)}
            </dd>
          </div>
        </dl>

        {dashboardError ? (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-3 text-xs text-[#FB7185]"
          >
            {dashboardError}
          </div>
        ) : null}

        {/* Pair New Windows Agent */}
        <div className="mt-5 rounded-lg border border-[#263859] bg-[#0A1120] p-4">
          <h3 className="text-sm font-bold text-[#F8FAFC]">
            Pasangkan Perangkat Baru (Windows .exe Agent)
          </h3>
          <p className="mt-1 text-xs text-[#94A3B8]">
            Buat kode pairing sekali pakai (berlaku 10 menit), lalu jalankan perintah di PC Windows
            Anda untuk menyambungkan Agent ke akun ini secara permanen.
          </p>

          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div className="min-w-[220px] flex-1">
              <label htmlFor="device-label-input" className="block text-xs text-[#CBD5E1]">
                Nama Label Perangkat (Opsional)
              </label>
              <input
                id="device-label-input"
                type="text"
                maxLength={80}
                value={deviceLabelInput}
                onChange={(e) => setDeviceLabelInput(e.target.value)}
                placeholder="Contoh: Laptop Kerja Windows 11"
                className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-xs text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#22D3EE]"
              />
            </div>

            <button
              type="button"
              disabled={generatingCode}
              onClick={() => void handleGeneratePairingCode()}
              className="inline-flex min-h-[42px] items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-xs font-semibold text-[#04121E] hover:bg-[#22D3EE] disabled:opacity-50"
            >
              {generatingCode ? 'Membuat Kode...' : 'Buat Kode Pairing Cloud'}
            </button>
          </div>

          {pairingCodeInfo ? (
            <div className="mt-4 space-y-2 rounded-lg border border-[#14B8A6]/40 bg-[#111C33] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-[#CBD5E1]">Kode Pairing Anda:</span>
                <span className="font-mono-tabular text-lg font-bold tracking-widest text-[#22D3EE]">
                  {pairingCodeInfo.pairing_code}
                </span>
              </div>
              <p className="text-xs text-[#94A3B8]">
                Jalankan perintah berikut pada PowerShell / Command Prompt di komputer target:
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#263859] bg-[#0A1120] p-2.5">
                <code className="overflow-x-auto font-mono-tabular text-xs text-[#E2E8F0]">
                  {pairCommand}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyCommand()}
                  className="inline-flex min-h-[34px] shrink-0 items-center rounded border border-[#263859] bg-[#182642] px-3 text-xs font-medium text-[#22D3EE] hover:border-[#22D3EE]"
                >
                  {copiedCmd ? 'Tersalin' : 'Salin Perintah'}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Connected Devices List */}
        <div className="mt-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-[#F8FAFC]">
              Daftar Perangkat Terdaftar ({devices.length})
            </h3>
            {devices.length > 0 ? (
              <select
                aria-label="Filter diagnosis berdasarkan perangkat"
                value={selectedDeviceFilter}
                onChange={(e) => setSelectedDeviceFilter(e.target.value)}
                className="min-h-[38px] rounded-lg border border-[#263859] bg-[#0A1120] px-3 text-xs text-[#E2E8F0]"
              >
                <option value="">Semua Perangkat</option>
                {devices.map((dev) => (
                  <option key={dev.id} value={dev.id}>
                    {dev.device_name} ({dev.hostname})
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          {devices.length === 0 ? (
            <p className="rounded-lg border border-[#263859] bg-[#0A1120] p-4 text-xs text-[#94A3B8]">
              Belum ada perangkat terpasang. Buat Kode Pairing Cloud di atas lalu jalankan pada
              FixIt Diagnostic Agent (.exe).
            </p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {devices.map((dev) => {
                const isActive = dev.status === 'active';
                return (
                  <article
                    key={dev.id}
                    className="flex flex-col justify-between gap-3 rounded-lg border border-[#263859] bg-[#0A1120] p-4"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="truncate text-sm font-bold text-[#F8FAFC]">
                          {dev.device_name}
                        </h4>
                        <span
                          className={`font-mono-tabular text-xs font-semibold ${
                            isActive ? 'text-[#34D399]' : 'text-[#94A3B8]'
                          }`}
                        >
                          {isActive ? 'Aktif' : 'Diputus'}
                        </span>
                      </div>
                      <p className="mt-1 font-mono-tabular text-xs text-[#94A3B8]">
                        {dev.os_name} · {dev.hostname} · Agent v{dev.agent_version}
                      </p>
                      <p className="mt-1.5 text-xs text-[#CBD5E1]">
                        Sync terakhir: {formatDateTime(dev.last_sync_at)} ·{' '}
                        {dev.diagnoses_count ?? 0} diagnosis
                      </p>
                    </div>

                    {isActive ? (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={disconnectingId === dev.id}
                          onClick={() => void handleDisconnectDevice(dev.id)}
                          className="inline-flex min-h-[36px] items-center rounded border border-[#FB7185]/40 bg-[#111C33] px-3 text-xs font-medium text-[#FB7185] hover:bg-[#1E1424] disabled:opacity-50"
                        >
                          {disconnectingId === dev.id ? 'Memutus...' : 'Putuskan Perangkat'}
                        </button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {/* Synced Cloud Diagnoses List */}
        <div className="mt-6 space-y-3 border-t border-[#263859] pt-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-[#F8FAFC]">
              Hasil Diagnosis Tersinkronisasi ({diagnoses.length})
            </h3>
            <span className="text-xs text-[#94A3B8]">
              Dijalankan oleh mesin Forward Chaining lokal pada masing-masing PC Agent
            </span>
          </div>

          {diagnoses.length === 0 ? (
            <p className="rounded-lg border border-[#263859] bg-[#0A1120] p-4 text-xs text-[#94A3B8]">
              Belum ada diagnosis yang disinkronkan dari Agent. Jalankan{' '}
              <code className="font-mono-tabular text-[#22D3EE]">
                FixIt-Diagnostic-Agent.exe --diagnose-now
              </code>{' '}
              atau mode daemon di komputer Anda.
            </p>
          ) : (
            <div className="space-y-3">
              {diagnoses.map((item) => (
                <article
                  key={item.id}
                  className="flex flex-col justify-between gap-3 rounded-lg border border-[#263859] bg-[#0A1120] p-4 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
                      <span className="text-[#14B8A6]">{item.device_name}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatDateTime(item.diagnosed_at)}</span>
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
                    <h4 className="mt-1 text-sm font-bold text-[#F8FAFC]">
                      {item.top_conclusion ?? 'Tidak Ada Aturan Cocok'}
                    </h4>
                    <p className="mt-1 line-clamp-2 text-xs text-[#CBD5E1]">
                      {item.summary_message}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={loadingDetailId === item.id}
                    onClick={() => void handleViewDetail(item.id)}
                    className="inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-semibold text-[#22D3EE] hover:border-[#22D3EE] disabled:opacity-50"
                  >
                    {loadingDetailId === item.id ? 'Memuat...' : 'Lihat Detail Diagnosis'}
                  </button>
                </article>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Selected Cloud Diagnosis Full Detail */}
      {detailAsDiagnosisResponse && selectedDetail ? (
        <div ref={detailRef} className="scroll-mt-20 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#263859] bg-[#111C33] px-5 py-3.5">
            <div className="font-mono-tabular text-xs text-[#CBD5E1]">
              <strong className="text-[#22D3EE]">{selectedDetail.device_name}</strong> ·{' '}
              {selectedDetail.device_os_name} · Agent v{selectedDetail.agent_version ?? '1.1.0'} ·
              KB v{selectedDetail.knowledge_base_version ?? '-'}
            </div>
            <button
              type="button"
              onClick={() => setSelectedDetail(null)}
              className="inline-flex min-h-[36px] items-center rounded border border-[#263859] bg-[#0A1120] px-3 text-xs text-[#CBD5E1] hover:border-[#22D3EE]"
            >
              Tutup Detail
            </button>
          </div>
          <DiagnosisResultView
            result={detailAsDiagnosisResponse}
            onResetDiagnosis={() => setSelectedDetail(null)}
            onOpenTools={onOpenTools}
          />
        </div>
      ) : null}
    </section>
  );
}
