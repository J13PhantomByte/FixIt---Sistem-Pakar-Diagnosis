import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {CATEGORIES, SYMPTOMS} from '../data/knowledgeBase';
import {getSupabaseConfig, isSupabaseConfigured} from '../lib/supabase';
import {ApiError} from '../services/api';
import {
  requestPasswordResetEmail,
  updateSupabasePassword,
  updateUserDisplayName,
} from '../services/authService';
import {
  cancelCloudDiagnosisJob,
  createCloudDiagnosisJob,
  createCloudPairingCode,
  disconnectCloudDevice,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  fetchCloudDiagnosisJobs,
  fetchCloudSyncStatus,
  isDeviceOnline,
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
  DiagnosisJob,
  DiagnosisJobStatus,
  DiagnosisResponse,
} from '../types/fixit';
import {DiagnosisResultView} from './DiagnosisResultView';

interface CloudSyncSectionProps {
  cloudUser: CloudUser | null;
  cloudAccessToken: string | null;
  passwordRecoveryMode?: boolean;
  onClearPasswordRecovery?: () => void;
  onAuthenticated: (user: CloudUser, accessToken: string) => void;
  onLoggedOut: () => void;
  onOpenTools: () => void;
}

const MAX_JOB_SYMPTOMS = 15;
const MANUAL_SYMPTOMS = SYMPTOMS.filter((s) => s.id.startsWith('G'));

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

function getJobStatusMeta(status: DiagnosisJobStatus): {
  label: string;
  badgeClass: string;
  description: string;
} {
  switch (status) {
    case 'pending':
      return {
        label: 'Menunggu Agent',
        badgeClass: 'border-[#FBBF24]/50 bg-[#1F1A12] text-[#FBBF24]',
        description: 'Job berada di antrean Supabase dan menunggu Agent PC mengambilnya.',
      };
    case 'claimed':
      return {
        label: 'Diambil Agent',
        badgeClass: 'border-[#22D3EE]/50 bg-[#0D212F] text-[#22D3EE]',
        description: 'Agent PC telah mengklaim job dan bersiap memindai perangkat keras.',
      };
    case 'running':
      return {
        label: 'Memindai & Forward Chaining',
        badgeClass: 'border-[#06B6D4]/60 bg-[#0D212F] text-[#22D3EE]',
        description:
          'Agent sedang membaca sensor CPU/RAM/Disk/GPU/Baterai dan mengevaluasi aturan.',
      };
    case 'completed':
      return {
        label: 'Selesai',
        badgeClass: 'border-[#34D399]/50 bg-[#0E241E] text-[#34D399]',
        description: 'Hasil diagnosis lokal telah dikirim ke Supabase dan siap ditinjau.',
      };
    case 'failed':
      return {
        label: 'Gagal',
        badgeClass: 'border-[#FB7185]/50 bg-[#25131B] text-[#FB7185]',
        description: 'Eksekusi diagnosis di Agent mengalami kegagalan.',
      };
    case 'expired':
      return {
        label: 'Kedaluwarsa',
        badgeClass: 'border-[#94A3B8]/40 bg-[#151E30] text-[#94A3B8]',
        description: 'Agent tidak aktif sebelum batas waktu tunggu job berakhir.',
      };
    case 'cancelled':
    default:
      return {
        label: 'Dibatalkan',
        badgeClass: 'border-[#94A3B8]/40 bg-[#151E30] text-[#94A3B8]',
        description: 'Permintaan diagnosis dibatalkan oleh pengguna.',
      };
  }
}

export function CloudSyncSection({
  cloudUser,
  cloudAccessToken,
  passwordRecoveryMode = false,
  onClearPasswordRecovery,
  onAuthenticated,
  onLoggedOut,
  onOpenTools,
}: CloudSyncSectionProps) {
  const [authMode, setAuthMode] = useState<'login' | 'register' | 'forgot'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [newRecoveryPassword, setNewRecoveryPassword] = useState('');
  const [recoverySubmitting, setRecoverySubmitting] = useState(false);

  const [editingProfile, setEditingProfile] = useState(false);
  const [profileNameInput, setProfileNameInput] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  const [syncStatus, setSyncStatus] = useState<CloudSyncStatusResponse | null>(null);
  const [devices, setDevices] = useState<CloudDevice[]>([]);
  const [jobs, setJobs] = useState<DiagnosisJob[]>([]);
  const [diagnoses, setDiagnoses] = useState<CloudDiagnosisSummary[]>([]);
  const [selectedDeviceFilter, setSelectedDeviceFilter] = useState<string>('');
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [realtimeMode, setRealtimeMode] = useState<RealtimeMode>('polling');

  const [deviceLabelInput, setDeviceLabelInput] = useState('');
  const [pairingCodeInfo, setPairingCodeInfo] = useState<CloudPairingCodeResponse | null>(null);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Remote diagnosis job trigger state
  const [selectedJobDeviceId, setSelectedJobDeviceId] = useState<string>('');
  const [selectedJobCategory, setSelectedJobCategory] = useState<string>('');
  const [selectedJobSymptoms, setSelectedJobSymptoms] = useState<string[]>([]);
  const [showOptionalSymptoms, setShowOptionalSymptoms] = useState<boolean>(false);
  const [symptomSearch, setSymptomSearch] = useState<string>('');
  const [creatingJob, setCreatingJob] = useState<boolean>(false);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null);
  const autoOpenedJobIdsRef = useRef<Set<string>>(new Set());

  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<CloudDiagnosisDetail | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  const detailRef = useRef<HTMLDivElement | null>(null);
  const supabaseReady = isSupabaseConfigured();
  const supabaseUrl = getSupabaseConfig().url;

  const activeDevices = useMemo(() => devices.filter((dev) => dev.status !== 'revoked'), [devices]);

  const filteredOptionalSymptoms = useMemo(() => {
    const q = symptomSearch.trim().toLowerCase();
    return MANUAL_SYMPTOMS.filter((sym) => {
      if (selectedJobCategory && !sym.category_ids.includes(selectedJobCategory)) {
        return false;
      }
      if (!q) return true;
      return (
        sym.id.toLowerCase().includes(q) ||
        sym.label.toLowerCase().includes(q) ||
        sym.description.toLowerCase().includes(q)
      );
    });
  }, [selectedJobCategory, symptomSearch]);

  const loadCloudData = useCallback(
    async (silent = false) => {
      if (!cloudAccessToken || !cloudUser) return;
      if (!silent) {
        setDashboardLoading(true);
      }
      setDashboardError(null);
      try {
        const [statusRes, jobList, diagList] = await Promise.all([
          fetchCloudSyncStatus(cloudAccessToken),
          fetchCloudDiagnosisJobs({limit: 15}),
          fetchCloudDiagnoses(cloudAccessToken, {
            deviceId: selectedDeviceFilter || undefined,
            limit: 25,
          }),
        ]);
        setSyncStatus(statusRes);
        setDevices(statusRes.devices);
        setJobs(jobList);
        setDiagnoses(diagList);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onLoggedOut();
          return;
        }
        setDashboardError(
          err instanceof ApiError
            ? err.message
            : 'Gagal memuat status perangkat, job diagnosis, dan riwayat dari Supabase.',
        );
      } finally {
        if (!silent) {
          setDashboardLoading(false);
        }
      }
    },
    [cloudAccessToken, cloudUser, onLoggedOut, selectedDeviceFilter],
  );

  useEffect(() => {
    if (!cloudAccessToken || !cloudUser) {
      setSyncStatus(null);
      setDevices([]);
      setJobs([]);
      setDiagnoses([]);
      setSelectedDetail(null);
      setPairingCodeInfo(null);
      setTrackedJobId(null);
      return;
    }
    setProfileNameInput(cloudUser.display_name);
    void loadCloudData(false);
  }, [cloudAccessToken, cloudUser, loadCloudData]);

  useEffect(() => {
    if (!cloudAccessToken || !cloudUser) return;
    return subscribeCloudUpdates({
      enabled: true,
      onUpdate: () => {
        void loadCloudData(true);
      },
      onModeChange: setRealtimeMode,
      pollIntervalMs: 3000,
    });
  }, [cloudAccessToken, cloudUser, loadCloudData]);

  useEffect(() => {
    if (activeDevices.length === 0) {
      setSelectedJobDeviceId('');
      return;
    }
    const currentValid = activeDevices.some((dev) => dev.id === selectedJobDeviceId);
    if (!currentValid) {
      const preferred = activeDevices.find((dev) => dev.effective_online) ?? activeDevices[0];
      setSelectedJobDeviceId(preferred.id);
    }
  }, [activeDevices, selectedJobDeviceId]);

  const handleViewDetail = useCallback(
    async (diagnosisId: string) => {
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
    },
    [cloudAccessToken],
  );

  useEffect(() => {
    if (!trackedJobId) return;
    const job = jobs.find((item) => item.id === trackedJobId);
    if (
      job &&
      job.status === 'completed' &&
      job.result_id &&
      !autoOpenedJobIdsRef.current.has(job.id)
    ) {
      autoOpenedJobIdsRef.current.add(job.id);
      void handleViewDetail(job.result_id);
    }
  }, [jobs, trackedJobId, handleViewDetail]);

  const handleAuthSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAuthError(null);
    setAuthNotice(null);
    setAuthLoading(true);
    try {
      if (authMode === 'forgot') {
        const msg = await requestPasswordResetEmail(email);
        setAuthNotice(msg);
        return;
      }

      if (authMode === 'register') {
        const res = await registerCloudUser({email, password, displayName});
        setPassword('');
        if (res.requiresEmailConfirmation || !res.access_token) {
          setAuthNotice(
            res.message ??
              'Akun berhasil didaftarkan di Supabase. Periksa email Anda untuk mengonfirmasi akun sebelum masuk.',
          );
          setAuthMode('login');
          return;
        }
        onAuthenticated(res.user, res.access_token);
        return;
      }

      const res = await loginCloudUser({email, password});
      setPassword('');
      onAuthenticated(res.user, res.access_token);
    } catch (err) {
      setAuthError(
        err instanceof ApiError
          ? err.message
          : 'Autentikasi gagal. Periksa email dan kata sandi Anda.',
      );
    } finally {
      setAuthLoading(false);
    }
  };

  const handlePasswordRecoverySubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAuthError(null);
    setAuthNotice(null);
    setRecoverySubmitting(true);
    try {
      await updateSupabasePassword(newRecoveryPassword);
      setNewRecoveryPassword('');
      setAuthNotice('Kata sandi akun berhasil diperbarui.');
      onClearPasswordRecovery?.();
    } catch (err) {
      setAuthError(err instanceof ApiError ? err.message : 'Gagal memperbarui kata sandi.');
    } finally {
      setRecoverySubmitting(false);
    }
  };

  const handleSaveProfileName = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!cloudUser || !cloudAccessToken) return;
    setSavingProfile(true);
    setDashboardError(null);
    try {
      const updated = await updateUserDisplayName(cloudUser.id, profileNameInput);
      onAuthenticated(updated, cloudAccessToken);
      setEditingProfile(false);
    } catch (err) {
      setDashboardError(err instanceof ApiError ? err.message : 'Gagal memperbarui profil.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleLogout = async () => {
    try {
      await logoutCloudUser();
    } catch {
      // Abaikan gangguan jaringan saat sign out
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
        err instanceof ApiError ? err.message : 'Gagal mencabut akses perangkat dari akun.',
      );
    } finally {
      setDisconnectingId(null);
    }
  };

  const toggleJobSymptom = (symptomId: string) => {
    setSelectedJobSymptoms((prev) => {
      if (prev.includes(symptomId)) {
        return prev.filter((id) => id !== symptomId);
      }
      if (prev.length >= MAX_JOB_SYMPTOMS) {
        return prev;
      }
      return [...prev, symptomId];
    });
  };

  const handleCreateDiagnosisJob = async () => {
    if (!selectedJobDeviceId) {
      setDashboardError('Pilih perangkat Windows Agent yang sudah dipasangkan terlebih dahulu.');
      return;
    }
    setCreatingJob(true);
    setDashboardError(null);
    try {
      const created = await createCloudDiagnosisJob({
        deviceId: selectedJobDeviceId,
        categoryId: selectedJobCategory || null,
        symptomIds: selectedJobSymptoms,
      });
      setTrackedJobId(created.id);
      setJobs((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setSelectedJobSymptoms([]);
      setShowOptionalSymptoms(false);
    } catch (err) {
      setDashboardError(
        err instanceof ApiError ? err.message : 'Gagal membuat permintaan diagnosis cloud.',
      );
    } finally {
      setCreatingJob(false);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (!cloudAccessToken) return;
    setCancellingJobId(jobId);
    setDashboardError(null);
    try {
      await cancelCloudDiagnosisJob(cloudAccessToken, jobId);
      await loadCloudData(true);
    } catch (err) {
      setDashboardError(err instanceof ApiError ? err.message : 'Gagal membatalkan job diagnosis.');
    } finally {
      setCancellingJobId(null);
    }
  };

  const edgeTargetUrl = supabaseUrl || 'https://PROJECT-REF.supabase.co';
  const pairCommand = pairingCodeInfo
    ? `FixIt-Diagnostic-Agent.exe --pair-cloud ${pairingCodeInfo.pairing_code} --cloud-url ${edgeTargetUrl}`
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

  if (passwordRecoveryMode && cloudAccessToken && cloudUser) {
    return (
      <section
        aria-labelledby="recovery-heading"
        className="rounded-xl border border-[#22D3EE]/50 bg-[#111C33] p-5 sm:p-6"
      >
        <h2 id="recovery-heading" className="text-lg font-bold text-[#F8FAFC]">
          Atur Ulang Kata Sandi Akun FixIt
        </h2>
        <p className="mt-1 text-xs text-[#CBD5E1]">
          Masukkan kata sandi baru untuk akun{' '}
          <strong className="text-[#22D3EE]">{cloudUser.email}</strong>.
        </p>

        <form onSubmit={handlePasswordRecoverySubmit} className="mt-4 max-w-md space-y-3">
          <div>
            <label
              htmlFor="recovery-password-input"
              className="block text-xs font-medium text-[#CBD5E1]"
            >
              Kata Sandi Baru (minimal 8 karakter)
            </label>
            <input
              id="recovery-password-input"
              type="password"
              required
              minLength={8}
              value={newRecoveryPassword}
              onChange={(e) => setNewRecoveryPassword(e.target.value)}
              placeholder="••••••••"
              className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#0A1120] px-3 text-sm text-[#F8FAFC]"
            />
          </div>
          {authError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-3 py-2 text-xs text-[#FB7185]"
            >
              {authError}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={recoverySubmitting}
              className="inline-flex min-h-[42px] items-center rounded-lg bg-[#06B6D4] px-4 text-xs font-semibold text-[#04121E] hover:bg-[#22D3EE] disabled:opacity-50"
            >
              {recoverySubmitting ? 'Menyimpan...' : 'Simpan Kata Sandi Baru'}
            </button>
            <button
              type="button"
              onClick={() => onClearPasswordRecovery?.()}
              className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-4 text-xs text-[#CBD5E1]"
            >
              Batal
            </button>
          </div>
        </form>
      </section>
    );
  }

  if (!cloudUser || !cloudAccessToken) {
    return (
      <section
        aria-labelledby="cloud-sync-auth-heading"
        className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
      >
        <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
          <div className="space-y-3 lg:col-span-6">
            <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
              Supabase Cloud · Arsitektur Client-Server HTTPS
            </p>
            <h2 id="cloud-sync-auth-heading" className="text-xl font-bold text-[#F8FAFC]">
              Dashboard Perangkat & Eksekusi Diagnosis Cloud
            </h2>
            <p className="text-sm leading-relaxed text-[#CBD5E1]">
              Website dan aplikasi desktop{' '}
              <code className="font-mono-tabular text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
              berkomunikasi penuh lewat HTTPS ke Supabase Cloud tanpa membuka port lokal ataupun
              izin jaringan browser. Cukup masuk ke akun FixIt Anda, pasangkan PC Windows melalui
              kode pairing sekali pakai, lalu jalankan diagnosis dari mana saja.
            </p>
            <ul className="space-y-1.5 text-xs text-[#94A3B8]">
              <li>
                • Mesin Forward Chaining & pembacaan sensor berjalan lokal di komputer pengguna.
              </li>
              <li>• Status Online/Offline, antrean job, dan hasil tampil via Supabase Realtime.</li>
              <li>• Seluruh data perangkat & hasil dilindungi Row Level Security (RLS).</li>
            </ul>
            {!supabaseReady ? (
              <div
                role="alert"
                className="rounded-lg border border-[#FBBF24]/50 bg-[#0A1120] p-3 text-xs text-[#FBBF24]"
              >
                Environment <code>VITE_SUPABASE_URL</code> dan{' '}
                <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> belum diatur pada deployment ini.
              </div>
            ) : null}
          </div>

          <div className="rounded-xl border border-[#263859] bg-[#0A1120] p-5 lg:col-span-6">
            <div className="flex flex-wrap gap-2 border-b border-[#263859] pb-3">
              <button
                type="button"
                onClick={() => {
                  setAuthMode('login');
                  setAuthError(null);
                  setAuthNotice(null);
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
                  setAuthNotice(null);
                }}
                className={`min-h-[38px] rounded-lg px-4 text-xs font-semibold transition-colors ${
                  authMode === 'register'
                    ? 'bg-[#06B6D4] text-[#04121E]'
                    : 'border border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#22D3EE]'
                }`}
              >
                Daftar Akun Baru
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('forgot');
                  setAuthError(null);
                  setAuthNotice(null);
                }}
                className={`min-h-[38px] rounded-lg px-3 text-xs font-medium transition-colors ${
                  authMode === 'forgot'
                    ? 'border border-[#22D3EE] bg-[#182642] text-[#22D3EE]'
                    : 'border border-[#263859] bg-[#111C33] text-[#94A3B8] hover:text-[#F8FAFC]'
                }`}
              >
                Lupa Kata Sandi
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

              {authMode !== 'forgot' ? (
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
              ) : null}

              {authNotice ? (
                <div
                  role="status"
                  className="rounded-lg border border-[#14B8A6]/50 bg-[#111C33] px-3.5 py-2.5 text-xs text-[#34D399]"
                >
                  {authNotice}
                </div>
              ) : null}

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
                disabled={authLoading || !supabaseReady}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-sm font-semibold text-[#04121E] transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
              >
                {authLoading
                  ? 'Memproses...'
                  : authMode === 'register'
                    ? 'Buat Akun Supabase & Buka Dashboard'
                    : authMode === 'forgot'
                      ? 'Kirim Tautan Reset Kata Sandi'
                      : 'Masuk ke Dashboard Cloud'}
              </button>
            </form>
          </div>
        </div>
      </section>
    );
  }

  const deviceLookup = new Map(devices.map((dev) => [dev.id, dev]));
  const activeJobCount = jobs.filter(
    (job) => job.status === 'pending' || job.status === 'claimed' || job.status === 'running',
  ).length;
  const selectedJobDevice = deviceLookup.get(selectedJobDeviceId) ?? null;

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
      <div className="rounded-xl border border-[#14B8A6]/40 bg-[#111C33] p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#263859] pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
              <span className="font-semibold text-[#34D399]">Akun Supabase Aktif</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#E2E8F0]">{cloudUser.display_name}</span>
              <span aria-hidden="true">({cloudUser.email})</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#22D3EE]">
                {realtimeMode === 'supabase_realtime'
                  ? 'Supabase Realtime Aktif'
                  : 'Pembaruan Otomatis (3d)'}
              </span>
            </div>
            <h2 id="cloud-hub-heading" className="mt-2 text-xl font-bold text-[#F8FAFC]">
              Hub Perangkat & Diagnosis Cloud Real-Time
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setEditingProfile((prev) => !prev)}
              className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
            >
              {editingProfile ? 'Tutup Profil' : 'Ubah Profil'}
            </button>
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

        {editingProfile ? (
          <form
            onSubmit={handleSaveProfileName}
            className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-[#263859] bg-[#0A1120] p-4"
          >
            <div className="min-w-[220px] flex-1">
              <label htmlFor="profile-display-name" className="block text-xs text-[#CBD5E1]">
                Nama Tampilan Profil
              </label>
              <input
                id="profile-display-name"
                type="text"
                required
                maxLength={100}
                value={profileNameInput}
                onChange={(e) => setProfileNameInput(e.target.value)}
                className="mt-1 min-h-[40px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-xs text-[#F8FAFC]"
              />
            </div>
            <button
              type="submit"
              disabled={savingProfile}
              className="inline-flex min-h-[40px] items-center rounded-lg bg-[#06B6D4] px-4 text-xs font-semibold text-[#04121E] hover:bg-[#22D3EE] disabled:opacity-50"
            >
              {savingProfile ? 'Menyimpan...' : 'Simpan Nama'}
            </button>
          </form>
        ) : null}

        {authNotice ? (
          <div
            role="status"
            className="mt-4 rounded-lg border border-[#14B8A6]/50 bg-[#0A1120] px-4 py-3 text-xs text-[#34D399]"
          >
            {authNotice}
          </div>
        ) : null}

        <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
            <dt className="text-xs text-[#94A3B8]">Perangkat Online</dt>
            <dd className="mt-1 font-mono-tabular text-xl font-bold text-[#34D399]">
              {syncStatus?.online_devices ?? 0}
              <span className="ml-1.5 text-xs font-normal text-[#94A3B8]">
                / {syncStatus?.active_devices ?? 0} aktif
              </span>
            </dd>
          </div>
          <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
            <dt className="text-xs text-[#94A3B8]">Antrean Job Aktif</dt>
            <dd className="mt-1 font-mono-tabular text-xl font-bold text-[#FBBF24]">
              {activeJobCount}
            </dd>
          </div>
          <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
            <dt className="text-xs text-[#94A3B8]">Diagnosis Tersimpan</dt>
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

        {/* 1. Remote Diagnosis Trigger Panel */}
        <div className="mt-5 rounded-lg border border-[#22D3EE]/40 bg-[#0A1120] p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#263859] pb-3">
            <div>
              <p className="font-mono-tabular text-xs font-medium text-[#22D3EE]">
                Eksekusi Jarak Jauh via Supabase Job Queue
              </p>
              <h3 className="mt-1 text-base font-bold text-[#F8FAFC]">
                Jalankan Diagnosis pada PC Agent
              </h3>
              <p className="mt-1 text-xs text-[#94A3B8]">
                Pilih PC yang sudah terhubung. Agent akan memindai sensor CPU, RAM, disk, GPU,
                baterai, dan jaringan secara lokal menggunakan mesin Forward Chaining, lalu mengirim
                hasilnya ke dashboard ini secara otomatis.
              </p>
            </div>
          </div>

          {activeDevices.length === 0 ? (
            <p className="mt-4 rounded-lg border border-[#263859] bg-[#111C33] p-3.5 text-xs text-[#94A3B8]">
              Belum ada perangkat aktif. Buat Kode Pairing di bagian bawah terlebih dahulu dan
              jalankan <code className="text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code> di
              komputer Windows Anda.
            </p>
          ) : (
            <div className="mt-4 space-y-4">
              <div className="grid gap-3 md:grid-cols-12 md:items-end">
                <div className="md:col-span-5">
                  <label htmlFor="job-device-select" className="block text-xs text-[#CBD5E1]">
                    Target Perangkat Agent
                  </label>
                  <select
                    id="job-device-select"
                    value={selectedJobDeviceId}
                    onChange={(e) => setSelectedJobDeviceId(e.target.value)}
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-xs text-[#F8FAFC]"
                  >
                    {activeDevices.map((dev) => {
                      const online = isDeviceOnline(dev);
                      return (
                        <option key={dev.id} value={dev.id}>
                          [{online ? 'Online' : 'Offline'}] {dev.device_name} ({dev.hostname})
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className="md:col-span-4">
                  <label htmlFor="job-category-select" className="block text-xs text-[#CBD5E1]">
                    Fokus Kategori (Opsional)
                  </label>
                  <select
                    id="job-category-select"
                    value={selectedJobCategory}
                    onChange={(e) => setSelectedJobCategory(e.target.value)}
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-xs text-[#F8FAFC]"
                  >
                    <option value="">Otomatis (Semua Kategori & Sensor)</option>
                    {CATEGORIES.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3">
                  <button
                    type="button"
                    disabled={creatingJob || !selectedJobDeviceId}
                    onClick={() => void handleCreateDiagnosisJob()}
                    className="inline-flex min-h-[42px] w-full items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-xs font-semibold text-[#04121E] transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
                  >
                    {creatingJob ? 'Mengirim Job...' : 'Minta Diagnosis Agent'}
                  </button>
                </div>
              </div>

              {selectedJobDevice && !isDeviceOnline(selectedJobDevice) ? (
                <div className="rounded-lg border border-[#FBBF24]/40 bg-[#1F1A12] px-3.5 py-2.5 text-xs text-[#FBBF24]">
                  Perangkat <strong>{selectedJobDevice.device_name}</strong> sedang{' '}
                  <strong>Offline</strong>. Anda tetap bisa mengirim permintaan; job akan menunggu
                  hingga 10 menit dan langsung dieksekusi begitu jendela terminal Agent dijalankan
                  di PC tersebut.
                </div>
              ) : null}

              <div>
                <button
                  type="button"
                  onClick={() => setShowOptionalSymptoms((prev) => !prev)}
                  className="text-xs font-medium text-[#22D3EE] hover:underline"
                >
                  {showOptionalSymptoms
                    ? 'Sembunyikan Gejala Tambahan (Opsional)'
                    : `+ Tambah Gejala Subjektif Pengguna (${selectedJobSymptoms.length} dipilih)`}
                </button>

                {showOptionalSymptoms ? (
                  <div className="mt-3 space-y-3 rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <input
                        type="text"
                        value={symptomSearch}
                        onChange={(e) => setSymptomSearch(e.target.value)}
                        placeholder="Cari gejala tambahan (mis. G08 mati mendadak, G19 BSOD)..."
                        className="min-h-[38px] flex-1 rounded-lg border border-[#263859] bg-[#0A1120] px-3 text-xs text-[#F8FAFC]"
                      />
                      <span className="font-mono-tabular text-xs text-[#22D3EE]">
                        {selectedJobSymptoms.length}/{MAX_JOB_SYMPTOMS} gejala
                      </span>
                    </div>
                    <div className="grid max-h-56 gap-2 overflow-y-auto sm:grid-cols-2">
                      {filteredOptionalSymptoms.map((sym) => {
                        const checked = selectedJobSymptoms.includes(sym.id);
                        return (
                          <label
                            key={sym.id}
                            className={`flex cursor-pointer items-start gap-2.5 rounded border p-2.5 text-xs ${
                              checked
                                ? 'border-[#22D3EE] bg-[#0D212F] text-[#F8FAFC]'
                                : 'border-[#263859] bg-[#0A1120] text-[#CBD5E1]'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleJobSymptom(sym.id)}
                              className="mt-0.5 h-4 w-4 shrink-0 accent-[#06B6D4]"
                            />
                            <span>
                              <strong className="font-mono-tabular text-[#14B8A6]">{sym.id}</strong>{' '}
                              {sym.label}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </div>

        {/* 2. Live Cloud Diagnosis Job Tracker */}
        {jobs.length > 0 ? (
          <div className="mt-5 space-y-3">
            <h3 className="text-sm font-bold text-[#F8FAFC]">
              Status Antrean Job Diagnosis ({jobs.length})
            </h3>
            <div className="space-y-2.5">
              {jobs.slice(0, 6).map((job) => {
                const dev = deviceLookup.get(job.device_id);
                const meta = getJobStatusMeta(job.status);
                const canCancel = job.status === 'pending' || job.status === 'claimed';
                return (
                  <article
                    key={job.id}
                    className={`flex flex-col justify-between gap-3 rounded-lg border bg-[#0A1120] p-3.5 sm:flex-row sm:items-center ${
                      trackedJobId === job.id ? 'border-[#22D3EE]/60' : 'border-[#263859]'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span
                          className={`rounded border px-2 py-0.5 font-mono-tabular font-semibold ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </span>
                        <span className="font-semibold text-[#E2E8F0]">
                          {dev?.device_name ?? 'Perangkat Agent'}
                        </span>
                        <span className="font-mono-tabular text-[#94A3B8]">
                          · {formatDateTime(job.requested_at)}
                        </span>
                        {job.requested_symptoms.length > 0 ? (
                          <span className="font-mono-tabular text-[#14B8A6]">
                            · Gejala: {job.requested_symptoms.join(', ')}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs text-[#94A3B8]">
                        {job.status === 'failed' && job.error_message
                          ? job.error_message
                          : meta.description}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {job.status === 'completed' && job.result_id ? (
                        <button
                          type="button"
                          disabled={loadingDetailId === job.result_id}
                          onClick={() => void handleViewDetail(job.result_id!)}
                          className="inline-flex min-h-[36px] items-center rounded-lg bg-[#06B6D4] px-3.5 text-xs font-semibold text-[#04121E] hover:bg-[#22D3EE] disabled:opacity-50"
                        >
                          {loadingDetailId === job.result_id
                            ? 'Memuat...'
                            : 'Lihat Hasil Diagnosis'}
                        </button>
                      ) : null}
                      {canCancel ? (
                        <button
                          type="button"
                          disabled={cancellingJobId === job.id}
                          onClick={() => void handleCancelJob(job.id)}
                          className="inline-flex min-h-[36px] items-center rounded-lg border border-[#FB7185]/40 bg-[#111C33] px-3 text-xs font-medium text-[#FB7185] hover:bg-[#1E1424] disabled:opacity-50"
                        >
                          {cancellingJobId === job.id ? 'Membatalkan...' : 'Batalkan'}
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* 3. Device Pairing Card */}
        <div className="mt-5 rounded-lg border border-[#263859] bg-[#0A1120] p-4">
          <h3 className="text-sm font-bold text-[#F8FAFC]">
            Pasangkan Perangkat Baru (Windows .exe Agent)
          </h3>
          <p className="mt-1 text-xs text-[#94A3B8]">
            Buat kode pairing sekali pakai (berlaku 10 menit). Anda dapat membuka langsung{' '}
            <code className="text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code> dan memasukkan Cloud
            URL serta kode pairing di terminal interaktif, atau jalankan perintah CLI di bawah ini.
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
                Tempelkan Cloud URL{' '}
                <code className="font-mono-tabular text-[#E2E8F0]">{edgeTargetUrl}</code> dan kode
                di atas ke terminal Agent, atau jalankan perintah berikut:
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

        {/* 4. Registered Devices Grid */}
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
              Belum ada perangkat terpasang. Buat Kode Pairing Cloud di atas lalu pasangkan dari
              FixIt Diagnostic Agent (.exe).
            </p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {devices.map((dev) => {
                const isRevoked = dev.status === 'revoked';
                const online = isDeviceOnline(dev);
                const statusLabel = isRevoked ? 'Dicabut' : online ? 'Online' : 'Offline';
                const statusClass = isRevoked
                  ? 'text-[#FB7185]'
                  : online
                    ? 'text-[#34D399]'
                    : 'text-[#FBBF24]';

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
                        <span className={`font-mono-tabular text-xs font-semibold ${statusClass}`}>
                          {statusLabel}
                        </span>
                      </div>
                      <p className="mt-1 font-mono-tabular text-xs text-[#94A3B8]">
                        {dev.os_name} · {dev.hostname} · Agent v{dev.agent_version}
                      </p>
                      {dev.processor_name ? (
                        <p className="mt-1 truncate text-xs text-[#CBD5E1]">
                          CPU: {dev.processor_name}
                        </p>
                      ) : null}
                      <p className="mt-1.5 text-xs text-[#94A3B8]">
                        Heartbeat: {formatDateTime(dev.last_seen_at)} · Sync:{' '}
                        {formatDateTime(dev.last_sync_at)} · {dev.diagnoses_count ?? 0} diagnosis
                      </p>
                    </div>

                    {!isRevoked ? (
                      <div className="flex flex-wrap justify-end gap-2">
                        <button
                          type="button"
                          disabled={disconnectingId === dev.id}
                          onClick={() => void handleDisconnectDevice(dev.id)}
                          className="inline-flex min-h-[36px] items-center rounded border border-[#FB7185]/40 bg-[#111C33] px-3 text-xs font-medium text-[#FB7185] hover:bg-[#1E1424] disabled:opacity-50"
                        >
                          {disconnectingId === dev.id
                            ? 'Mencabut...'
                            : 'Putuskan & Cabut Perangkat'}
                        </button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {/* 5. Synced Diagnosis History */}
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
              Belum ada diagnosis yang tersimpan. Klik <strong>Minta Diagnosis Agent</strong> di
              atas saat Agent online, atau jalankan{' '}
              <code className="font-mono-tabular text-[#22D3EE]">
                FixIt-Diagnostic-Agent.exe --diagnose-now
              </code>{' '}
              pada komputer target.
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

      {detailAsDiagnosisResponse && selectedDetail ? (
        <div ref={detailRef} className="scroll-mt-20 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#263859] bg-[#111C33] px-5 py-3.5">
            <div className="font-mono-tabular text-xs text-[#CBD5E1]">
              <strong className="text-[#22D3EE]">{selectedDetail.device_name}</strong> ·{' '}
              {selectedDetail.device_os_name} · Agent v{selectedDetail.agent_version ?? '2.0.0'} ·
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
