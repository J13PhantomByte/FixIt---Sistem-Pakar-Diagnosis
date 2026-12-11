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
  cancelGuestDiagnosisJob,
  createCloudPairingCode,
  createScanSession,
  disconnectCloudDevice,
  disconnectGuestSession,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  fetchCloudDiagnosisJobs,
  fetchCloudSyncStatus,
  fetchGuestDashboardStatus,
  fetchGuestDiagnosisDetail,
  fetchScanStatus,
  isDeviceOnline,
  loginCloudUser,
  logoutCloudUser,
  registerCloudUser,
  revokeGuestDevice,
} from '../services/cloudApi';
import {subscribeCloudUpdates, type RealtimeMode} from '../services/realtimeClient';
import type {
  CloudDevice,
  CloudDiagnosisDetail,
  CloudDiagnosisSummary,
  CloudPairingCodeResponse,
  CloudSyncStatusResponse,
  CloudUser,
  CreateScanResponse,
  DiagnosisJob,
  DiagnosisJobStatus,
  DiagnosisResponse,
  GuestSessionInfo,
  ScanStatusResponse,
} from '../types/fixit';
import {DiagnosisResultView} from './DiagnosisResultView';
import {HardwareTelemetryGrid} from './HardwareTelemetryGrid';

interface CloudSyncSectionProps {
  cloudUser: CloudUser | null;
  cloudAccessToken: string | null;
  guestSession?: GuestSessionInfo | null;
  claimingDevice?: boolean;
  claimNotice?: string | null;
  claimError?: string | null;
  cloudRefreshNonce?: number;
  onClearClaimFeedback?: () => void;
  onClearGuestSession?: () => void;
  onGuestSessionActivated?: (session: GuestSessionInfo) => Promise<void> | void;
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

function isSafeClaimUri(uri: string | null | undefined): uri is string {
  return Boolean(
    uri && /^fixit:\/\/claim\?token=fxt_claim_[A-Za-z0-9_-]{16,140}$/.test(uri.trim()),
  );
}

function getJobStatusMeta(status: DiagnosisJobStatus): {
  label: string;
  badgeClass: string;
  description: string;
} {
  switch (status) {
    case 'waiting_for_agent':
      return {
        label: 'Menunggu Windows Agent',
        badgeClass: 'border-[#FBBF24]/50 bg-[#1F1A12] text-[#FBBF24]',
        description:
          'Sesi scan siap. Buka FixIt Agent di komputer Anda atau jalankan perintah klaim sekali pakai.',
      };
    case 'pending':
      return {
        label: 'Menunggu Antrean Agent',
        badgeClass: 'border-[#FBBF24]/50 bg-[#1F1A12] text-[#FBBF24]',
        description: 'Job berada di antrean Supabase dan menunggu Agent PC mengambilnya.',
      };
    case 'claimed':
      return {
        label: 'Diambil Agent',
        badgeClass: 'border-[#22D3EE]/50 bg-[#0D212F] text-[#22D3EE]',
        description: 'Agent PC telah mengklaim sesi scan dan bersiap mengumpulkan telemetri.',
      };
    case 'collecting':
      return {
        label: 'Mengumpulkan Telemetri',
        badgeClass: 'border-[#06B6D4]/60 bg-[#0D212F] text-[#22D3EE]',
        description: 'Agent sedang membaca sensor CPU, RAM, Disk, GPU, Baterai, dan Jaringan.',
      };
    case 'uploading':
      return {
        label: 'Mengunggah Telemetri',
        badgeClass: 'border-[#06B6D4]/60 bg-[#0D212F] text-[#22D3EE]',
        description: 'Agent sedang mengirim snapshot telemetri tervalidasi melalui HTTPS.',
      };
    case 'processing':
      return {
        label: 'Forward Chaining di Cloud',
        badgeClass: 'border-[#14B8A6]/60 bg-[#0D2426] text-[#14B8A6]',
        description:
          'Supabase Edge Engine sedang mengevaluasi aturan sistem pakar Forward Chaining.',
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
        description: 'Laporan diagnosis Forward Chaining telah tersimpan dan siap ditinjau.',
      };
    case 'failed':
      return {
        label: 'Gagal',
        badgeClass: 'border-[#FB7185]/50 bg-[#25131B] text-[#FB7185]',
        description: 'Eksekusi scan atau evaluasi telemetri mengalami kegagalan.',
      };
    case 'expired':
      return {
        label: 'Kedaluwarsa',
        badgeClass: 'border-[#94A3B8]/40 bg-[#151E30] text-[#94A3B8]',
        description: 'Agent tidak aktif sebelum batas waktu tunggu sesi scan berakhir.',
      };
    case 'cancelled':
    default:
      return {
        label: 'Dibatalkan',
        badgeClass: 'border-[#94A3B8]/40 bg-[#151E30] text-[#94A3B8]',
        description: 'Permintaan scan dibatalkan oleh pengguna.',
      };
  }
}

function toDiagnosisResponse(detail: CloudDiagnosisDetail): DiagnosisResponse {
  const validStatus =
    detail.status === 'full_match' ||
    detail.status === 'partial_match' ||
    detail.status === 'no_match' ||
    detail.status === 'no_valid_symptoms'
      ? detail.status
      : 'no_match';
  return {
    diagnosis_id: detail.diagnosis_id,
    timestamp: detail.diagnosed_at,
    history_id: detail.id,
    created_at: detail.synced_at,
    source_type: detail.source_type,
    status: validStatus,
    risk_level: detail.risk_level ?? null,
    engine_version: detail.engine_version ?? null,
    engine_source: detail.engine_source ?? null,
    category_id: detail.category_id,
    selected_symptoms: detail.selected_symptoms,
    unknown_symptoms: detail.unknown_symptoms,
    collected_facts: detail.collected_facts,
    detected_facts: detail.detected_facts,
    evidence: detail.evidence,
    unsupported_sensors: detail.unsupported_sensors,
    matched_rules: detail.matched_rules,
    recommendations: detail.recommendations,
    inference_trace: detail.inference_trace,
    formula_explanation: detail.formula_explanation,
    summary_message: detail.summary_message,
  };
}

export function CloudSyncSection({
  cloudUser,
  cloudAccessToken,
  guestSession = null,
  claimingDevice = false,
  claimNotice = null,
  claimError = null,
  cloudRefreshNonce = 0,
  onClearClaimFeedback,
  onClearGuestSession,
  onGuestSessionActivated,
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

  const [activeWebsiteScan, setActiveWebsiteScan] = useState<CreateScanResponse | null>(null);
  const [activeScanStatus, setActiveScanStatus] = useState<ScanStatusResponse | null>(null);
  const [startingWebsiteScan, setStartingWebsiteScan] = useState<boolean>(false);
  const [websiteScanError, setWebsiteScanError] = useState<string | null>(null);
  const [copiedClaimCli, setCopiedClaimCli] = useState<boolean>(false);

  const detailRef = useRef<HTMLDivElement | null>(null);
  const supabaseReady = isSupabaseConfigured();
  const supabaseUrl = getSupabaseConfig().url;

  const isAuthenticatedMode = Boolean(cloudUser && cloudAccessToken);
  const isGuestMode = !isAuthenticatedMode && Boolean(guestSession);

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

  const loadAccountData = useCallback(
    async (silent = false) => {
      if (!cloudAccessToken || !cloudUser) return;
      if (!silent) setDashboardLoading(true);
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
        if (!silent) setDashboardLoading(false);
      }
    },
    [cloudAccessToken, cloudUser, onLoggedOut, selectedDeviceFilter],
  );

  const loadGuestData = useCallback(
    async (silent = false) => {
      if (!guestSession) return;
      if (!silent) setDashboardLoading(true);
      setDashboardError(null);
      try {
        const status = await fetchGuestDashboardStatus(guestSession.guest_session_token);
        const online = isDeviceOnline(status.device);
        setDevices([status.device]);
        setJobs(status.jobs);
        setDiagnoses(status.diagnoses);
        setSyncStatus({
          scope: 'guest',
          total_devices: 1,
          active_devices: status.device.status !== 'revoked' ? 1 : 0,
          online_devices: online ? 1 : 0,
          total_synced_diagnoses: status.total_synced_diagnoses,
          last_synced_at: status.device.last_sync_at,
          devices: [status.device],
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onClearGuestSession?.();
          setDashboardError('Sesi tamu perangkat telah berakhir atau dicabut.');
          return;
        }
        setDashboardError(
          err instanceof ApiError ? err.message : 'Gagal memuat status perangkat tamu dari cloud.',
        );
      } finally {
        if (!silent) setDashboardLoading(false);
      }
    },
    [guestSession, onClearGuestSession],
  );

  useEffect(() => {
    if (isAuthenticatedMode && cloudUser) {
      setProfileNameInput(cloudUser.display_name);
      void loadAccountData(false);
      return;
    }
    if (isGuestMode) {
      void loadGuestData(false);
      return;
    }
    setSyncStatus(null);
    setDevices([]);
    setJobs([]);
    setDiagnoses([]);
    setSelectedDetail(null);
    setPairingCodeInfo(null);
    setTrackedJobId(null);
  }, [
    isAuthenticatedMode,
    isGuestMode,
    cloudUser,
    cloudRefreshNonce,
    loadAccountData,
    loadGuestData,
  ]);

  useEffect(() => {
    if (isAuthenticatedMode) {
      return subscribeCloudUpdates({
        enabled: true,
        onUpdate: () => {
          void loadAccountData(true);
        },
        onModeChange: setRealtimeMode,
        pollIntervalMs: 3000,
      });
    }
    if (isGuestMode && guestSession) {
      return subscribeCloudUpdates({
        enabled: true,
        guestRealtimeTopic: guestSession.realtime_topic,
        onUpdate: () => {
          void loadGuestData(true);
        },
        onModeChange: setRealtimeMode,
        pollIntervalMs: 2500,
      });
    }
    return () => {};
  }, [isAuthenticatedMode, isGuestMode, guestSession, loadAccountData, loadGuestData]);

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
      setLoadingDetailId(diagnosisId);
      setDashboardError(null);
      try {
        const detail = cloudAccessToken
          ? await fetchCloudDiagnosisDetail(cloudAccessToken, diagnosisId)
          : guestSession
            ? await fetchGuestDiagnosisDetail(guestSession.guest_session_token, diagnosisId)
            : null;
        if (detail) {
          setSelectedDetail(detail);
          window.setTimeout(() => {
            detailRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'});
          }, 50);
        }
      } catch (err) {
        setDashboardError(
          err instanceof ApiError ? err.message : 'Gagal memuat detail diagnosis cloud.',
        );
      } finally {
        setLoadingDetailId(null);
      }
    },
    [cloudAccessToken, guestSession],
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

  const pollActiveWebsiteScan = useCallback(async () => {
    if (!activeWebsiteScan) return;
    try {
      const statusRes = await fetchScanStatus(activeWebsiteScan.scan_session_id, {
        accessToken: cloudAccessToken,
        guestSessionToken:
          activeWebsiteScan.guest_session_token ?? guestSession?.guest_session_token ?? null,
      });
      setActiveScanStatus(statusRes);
      if (
        statusRes.device?.id &&
        activeWebsiteScan.guest_session_token &&
        !isAuthenticatedMode &&
        !guestSession
      ) {
        void onGuestSessionActivated?.({
          device_id: statusRes.device.id,
          device_name: statusRes.device.device_name,
          guest_session_token: activeWebsiteScan.guest_session_token,
          realtime_topic: activeWebsiteScan.realtime_topic ?? '',
          expires_at: activeWebsiteScan.expires_at,
        });
      }
      if (statusRes.report && !autoOpenedJobIdsRef.current.has(statusRes.scan_session.id)) {
        autoOpenedJobIdsRef.current.add(statusRes.scan_session.id);
        setSelectedDetail(statusRes.report);
      }
    } catch {
      // Abaikan gangguan polling sementara
    }
  }, [
    activeWebsiteScan,
    cloudAccessToken,
    guestSession,
    isAuthenticatedMode,
    onGuestSessionActivated,
  ]);

  useEffect(() => {
    if (!activeWebsiteScan) return;
    const currentStatus = activeScanStatus?.scan_session.status ?? activeWebsiteScan.status;
    const isTerminal =
      currentStatus === 'completed' ||
      currentStatus === 'failed' ||
      currentStatus === 'expired' ||
      currentStatus === 'cancelled';
    if (isTerminal) return;

    void pollActiveWebsiteScan();
    return subscribeCloudUpdates({
      enabled: true,
      guestRealtimeTopic:
        activeWebsiteScan.realtime_topic ?? guestSession?.realtime_topic ?? undefined,
      onUpdate: () => {
        void pollActiveWebsiteScan();
      },
      pollIntervalMs: 2500,
    });
  }, [
    activeWebsiteScan,
    activeScanStatus?.scan_session.status,
    guestSession?.realtime_topic,
    pollActiveWebsiteScan,
  ]);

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

  const handleEndGuestSession = async () => {
    if (!guestSession) return;
    setDashboardError(null);
    try {
      await disconnectGuestSession(guestSession.guest_session_token);
    } catch {
      // Tetap bersihkan sesi lokal walau sesi server sudah kedaluwarsa
    }
    onClearGuestSession?.();
  };

  const handleRevokeGuestDevice = async () => {
    if (!guestSession) return;
    setDisconnectingId(guestSession.device_id);
    setDashboardError(null);
    try {
      await revokeGuestDevice(guestSession.guest_session_token);
      onClearGuestSession?.();
    } catch (err) {
      setDashboardError(
        err instanceof ApiError ? err.message : 'Gagal mencabut perangkat dari sesi tamu.',
      );
    } finally {
      setDisconnectingId(null);
    }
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
      await loadAccountData(true);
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

  const handleStartWebsiteScan = async (options: {preferClaim?: boolean} = {}) => {
    setStartingWebsiteScan(true);
    setWebsiteScanError(null);
    setDashboardError(null);
    setCopiedClaimCli(false);
    try {
      const scanRes = await createScanSession({
        deviceId: options.preferClaim ? null : selectedJobDeviceId || null,
        categoryId: selectedJobCategory || null,
        symptomIds: selectedJobSymptoms,
        preferClaim: Boolean(options.preferClaim),
        accessToken: cloudAccessToken,
        guestSessionToken: guestSession?.guest_session_token ?? null,
      });
      setActiveWebsiteScan(scanRes);
      setActiveScanStatus(null);
      setTrackedJobId(scanRes.scan_session_id);
      if (scanRes.job) {
        setJobs((prev) => [scanRes.job, ...prev.filter((item) => item.id !== scanRes.job.id)]);
      }
      setSelectedJobSymptoms([]);
      setShowOptionalSymptoms(false);
    } catch (err) {
      const msg =
        err instanceof ApiError ? err.message : 'Gagal membuat sesi scan komputer di cloud.';
      setWebsiteScanError(msg);
      setDashboardError(msg);
    } finally {
      setStartingWebsiteScan(false);
    }
  };

  const handleCreateDiagnosisJob = async () => {
    if (!isGuestMode && !selectedJobDeviceId) {
      setDashboardError('Pilih perangkat Windows Agent terlebih dahulu.');
      return;
    }
    setCreatingJob(true);
    setDashboardError(null);
    try {
      const scanRes = await createScanSession({
        deviceId: isGuestMode ? (guestSession?.device_id ?? null) : selectedJobDeviceId,
        categoryId: selectedJobCategory || null,
        symptomIds: selectedJobSymptoms,
        accessToken: cloudAccessToken,
        guestSessionToken: guestSession?.guest_session_token ?? null,
      });
      setTrackedJobId(scanRes.scan_session_id);
      setJobs((prev) => [scanRes.job, ...prev.filter((item) => item.id !== scanRes.job.id)]);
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
    setCancellingJobId(jobId);
    setDashboardError(null);
    try {
      if (isGuestMode && guestSession) {
        await cancelGuestDiagnosisJob(guestSession.guest_session_token, jobId);
        await loadGuestData(true);
      } else if (cloudAccessToken) {
        await cancelCloudDiagnosisJob(cloudAccessToken, jobId);
        await loadAccountData(true);
      }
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
  const claimCliCommand = activeWebsiteScan?.claim_token
    ? `FixIt-Diagnostic-Agent.exe --claim ${activeWebsiteScan.claim_token}`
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

  const handleCopyClaimCommand = async () => {
    if (!claimCliCommand || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(claimCliCommand);
      setCopiedClaimCli(true);
    } catch {
      setCopiedClaimCli(false);
    }
  };

  const renderWebsiteClaimBanner = () => {
    if (!activeWebsiteScan) return null;
    const currentStatus = activeScanStatus?.scan_session.status ?? activeWebsiteScan.status;
    const statusMeta = getJobStatusMeta(currentStatus);
    const validClaimUri = isSafeClaimUri(activeWebsiteScan.claim_uri)
      ? activeWebsiteScan.claim_uri
      : null;

    return (
      <div className="rounded-xl border border-[#22D3EE]/50 bg-[#0D1A2D] p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className={`rounded border px-2 py-0.5 font-mono-tabular font-semibold ${statusMeta.badgeClass}`}
              >
                {statusMeta.label}
              </span>
              <span className="font-mono-tabular text-[#94A3B8]">
                Sesi: {activeWebsiteScan.scan_session_id.slice(0, 8)}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-[#CBD5E1]">{statusMeta.description}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              setActiveWebsiteScan(null);
              setActiveScanStatus(null);
            }}
            className="inline-flex min-h-[34px] items-center rounded border border-[#263859] bg-[#0A1120] px-3 text-xs text-[#94A3B8] hover:text-[#F8FAFC]"
          >
            Tutup Sesi
          </button>
        </div>

        {currentStatus === 'waiting_for_agent' && activeWebsiteScan.claim_token ? (
          <div className="mt-4 space-y-3 border-t border-[#263859] pt-3">
            <div className="flex flex-wrap items-center gap-3">
              {validClaimUri ? (
                <a
                  href={validClaimUri}
                  className="inline-flex min-h-[42px] items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-xs font-semibold text-[#04121E] transition-colors hover:bg-[#22D3EE]"
                >
                  Buka FixIt Windows Agent (fixit://)
                </a>
              ) : null}
              <button
                type="button"
                onClick={() => void pollActiveWebsiteScan()}
                className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#111C33] px-3.5 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
              >
                Periksa Status Scan
              </button>
            </div>
            <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-3">
              <p className="text-xs text-[#94A3B8]">
                Jika browser tidak memicu protocol <code className="text-[#22D3EE]">fixit://</code>,
                jalankan perintah berikut pada Windows Agent:
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <code className="overflow-x-auto font-mono-tabular text-xs text-[#E2E8F0]">
                  {claimCliCommand}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyClaimCommand()}
                  className="inline-flex min-h-[34px] shrink-0 items-center rounded border border-[#263859] bg-[#182642] px-3 text-xs font-medium text-[#22D3EE] hover:border-[#22D3EE]"
                >
                  {copiedClaimCli ? 'Tersalin' : 'Salin Perintah'}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {activeScanStatus?.report ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#263859] pt-3">
            <span className="text-xs font-semibold text-[#34D399]">
              Hasil analisis Cloud Forward Chaining sudah tersedia di bawah.
            </span>
            <button
              type="button"
              onClick={() => setSelectedDetail(activeScanStatus.report)}
              className="inline-flex min-h-[36px] items-center rounded-lg bg-[#06B6D4] px-3.5 text-xs font-semibold text-[#04121E] hover:bg-[#22D3EE]"
            >
              Tampilkan Laporan
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderOptionalAuthForm = (heading: string, subcopy: string, submitLabel: string) => (
    <div className="rounded-xl border border-[#263859] bg-[#0A1120] p-5">
      <div className="mb-3 space-y-1">
        <h3 className="text-base font-bold text-[#F8FAFC]">{heading}</h3>
        <p className="text-xs leading-relaxed text-[#94A3B8]">{subcopy}</p>
      </div>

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
            <label htmlFor="cloud-name-input" className="block text-xs font-medium text-[#CBD5E1]">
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
          <label htmlFor="cloud-email-input" className="block text-xs font-medium text-[#CBD5E1]">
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
              ? 'Daftar Akun & Sinkronkan'
              : authMode === 'forgot'
                ? 'Kirim Tautan Reset Kata Sandi'
                : submitLabel}
        </button>
      </form>
    </div>
  );

  // 1. Password recovery view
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

  // 2. Zero-Config Onboarding (neither authenticated nor claimed guest device)
  if (!isAuthenticatedMode && !isGuestMode) {
    const onboardingResult = selectedDetail ? toDiagnosisResponse(selectedDetail) : null;
    return (
      <section
        aria-labelledby="cloud-sync-auth-heading"
        className="space-y-6 rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
      >
        {claimingDevice ? (
          <div
            role="status"
            className="rounded-lg border border-[#22D3EE]/50 bg-[#0D212F] px-4 py-3 text-xs text-[#22D3EE]"
          >
            Menghubungkan perangkat Anda secara otomatis ke dashboard browser ini...
          </div>
        ) : null}

        {claimError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-3 text-xs text-[#FB7185]"
          >
            <span>{claimError}</span>
            {onClearClaimFeedback ? (
              <button
                type="button"
                onClick={onClearClaimFeedback}
                className="text-xs font-semibold underline"
              >
                Tutup
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
          <div className="space-y-4 lg:col-span-6">
            <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
              Cloud Architecture Option A · Tanpa Login & Tanpa Pairing
            </p>
            <h2 id="cloud-sync-auth-heading" className="text-xl font-bold text-[#F8FAFC]">
              Pindai Komputer Sekarang via Cloud & Windows Agent
            </h2>
            <p className="text-sm leading-relaxed text-[#CBD5E1]">
              Klik tombol di bawah untuk memulai sesi scan instan, atau jalankan{' '}
              <code className="font-mono-tabular text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
              pada PC Windows Anda. Agent membaca sensor secara read-only dan mengirim telemetri ke{' '}
              <strong className="text-[#22D3EE]">Supabase Edge Forward Chaining</strong>.
            </p>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={startingWebsiteScan || !supabaseReady}
                onClick={() => void handleStartWebsiteScan({preferClaim: true})}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#06B6D4] px-5 py-2.5 text-sm font-semibold text-[#04121E] transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
              >
                {startingWebsiteScan ? 'Membuat Sesi Scan...' : 'Pindai Komputer Sekarang'}
              </button>
            </div>

            {websiteScanError ? (
              <div
                role="alert"
                className="rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-3.5 py-2.5 text-xs text-[#FB7185]"
              >
                {websiteScanError}
              </div>
            ) : null}

            {renderWebsiteClaimBanner()}

            <ol className="space-y-2.5 rounded-lg border border-[#263859] bg-[#0A1120] p-4 text-xs leading-relaxed text-[#CBD5E1]">
              <li>
                <strong className="font-mono-tabular text-[#22D3EE]">01.</strong> Klik{' '}
                <strong>Pindai Komputer Sekarang</strong> atau jalankan{' '}
                <code className="font-mono-tabular">FixIt-Diagnostic-Agent.exe</code> di Windows.
              </li>
              <li>
                <strong className="font-mono-tabular text-[#22D3EE]">02.</strong> Agent otomatis
                mengklaim sesi scan, membaca sensor CPU/RAM/Disk/Baterai/Suhu, dan mengirim
                telemetri melalui HTTPS.
              </li>
              <li>
                <strong className="font-mono-tabular text-[#22D3EE]">03.</strong> Supabase Edge
                Function mengevaluasi aturan Forward Chaining dan menampilkan Risk Level serta
                rekomendasi secara real-time.
              </li>
            </ol>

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

          <div className="lg:col-span-6">
            {renderOptionalAuthForm(
              'Masuk / Daftar Akun (Opsional)',
              'Akun hanya diperlukan jika Anda ingin mengakses riwayat perangkat yang sama dari browser atau komputer lain.',
              'Masuk ke Akun FixIt',
            )}
          </div>
        </div>

        {onboardingResult && selectedDetail ? (
          <div className="border-t border-[#263859] pt-5">
            <DiagnosisResultView
              result={onboardingResult}
              onResetDiagnosis={() => setSelectedDetail(null)}
              onOpenTools={onOpenTools}
            />
          </div>
        ) : null}
      </section>
    );
  }

  // 3. Connected Dashboard Hub (supports both Guest Mode and Authenticated Account Mode)
  const deviceLookup = new Map(devices.map((dev) => [dev.id, dev]));
  const activeJobCount = jobs.filter(
    (job) =>
      job.status === 'pending' ||
      job.status === 'waiting_for_agent' ||
      job.status === 'claimed' ||
      job.status === 'collecting' ||
      job.status === 'uploading' ||
      job.status === 'processing' ||
      job.status === 'running',
  ).length;
  const selectedJobDevice =
    deviceLookup.get(selectedJobDeviceId) ?? activeDevices[0] ?? devices[0] ?? null;

  const detailAsDiagnosisResponse: DiagnosisResponse | null = selectedDetail
    ? toDiagnosisResponse(selectedDetail)
    : null;

  return (
    <section aria-labelledby="cloud-hub-heading" className="space-y-6">
      <div className="rounded-xl border border-[#14B8A6]/40 bg-[#111C33] p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#263859] pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
              {isAuthenticatedMode && cloudUser ? (
                <>
                  <span className="font-semibold text-[#34D399]">Akun Supabase Aktif</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-[#E2E8F0]">{cloudUser.display_name}</span>
                  <span aria-hidden="true">({cloudUser.email})</span>
                </>
              ) : (
                <>
                  <span className="font-semibold text-[#22D3EE]">Mode Tamu Terisolasi</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-[#E2E8F0]">
                    {selectedJobDevice?.device_name ??
                      guestSession?.device_name ??
                      'Perangkat Lokal'}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="text-[#22D3EE]">
                {realtimeMode === 'supabase_realtime'
                  ? 'Supabase Realtime Aktif'
                  : 'Pembaruan Otomatis'}
              </span>
            </div>
            <h2 id="cloud-hub-heading" className="mt-2 text-xl font-bold text-[#F8FAFC]">
              {isAuthenticatedMode
                ? 'Hub Perangkat & Diagnosis Cloud Real-Time'
                : 'Dashboard Perangkat Otomatis (Mode Tamu)'}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAuthenticatedMode ? (
              <button
                type="button"
                onClick={() => setEditingProfile((prev) => !prev)}
                className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
              >
                {editingProfile ? 'Tutup Profil' : 'Ubah Profil'}
              </button>
            ) : null}

            <button
              type="button"
              disabled={dashboardLoading}
              onClick={() =>
                void (isAuthenticatedMode ? loadAccountData(false) : loadGuestData(false))
              }
              className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-semibold text-[#F1F5F9] hover:border-[#22D3EE] disabled:opacity-50"
            >
              {dashboardLoading ? 'Menyegarkan...' : 'Segarkan'}
            </button>

            {isAuthenticatedMode ? (
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#FB7185] hover:text-[#FB7185]"
              >
                Keluar
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void handleEndGuestSession()}
                  className="inline-flex min-h-[42px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
                >
                  Tutup Sesi Browser
                </button>
                <button
                  type="button"
                  disabled={disconnectingId === guestSession?.device_id}
                  onClick={() => void handleRevokeGuestDevice()}
                  className="inline-flex min-h-[42px] items-center rounded-lg border border-[#FB7185]/40 bg-[#0A1120] px-3.5 py-2 text-xs font-medium text-[#FB7185] hover:bg-[#1E1424] disabled:opacity-50"
                >
                  {disconnectingId === guestSession?.device_id
                    ? 'Mencabut...'
                    : 'Putuskan Perangkat'}
                </button>
              </>
            )}
          </div>
        </div>

        {claimNotice ? (
          <div
            role="status"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#14B8A6]/50 bg-[#0A1120] px-4 py-3 text-xs text-[#34D399]"
          >
            <span>{claimNotice}</span>
            {onClearClaimFeedback ? (
              <button
                type="button"
                onClick={onClearClaimFeedback}
                className="text-xs font-semibold underline"
              >
                Tutup
              </button>
            ) : null}
          </div>
        ) : null}

        {claimError ? (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-3 text-xs text-[#FB7185]"
          >
            <span>{claimError}</span>
            {onClearClaimFeedback ? (
              <button
                type="button"
                onClick={onClearClaimFeedback}
                className="text-xs font-semibold underline"
              >
                Tutup
              </button>
            ) : null}
          </div>
        ) : null}

        {isAuthenticatedMode && editingProfile ? (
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
            <dt className="text-xs text-[#94A3B8]">
              {isGuestMode ? 'Status Perangkat' : 'Perangkat Online'}
            </dt>
            <dd className="mt-1 font-mono-tabular text-xl font-bold text-[#34D399]">
              {isGuestMode ? (
                selectedJobDevice && isDeviceOnline(selectedJobDevice) ? (
                  'Online'
                ) : (
                  <span className="text-[#FBBF24]">Offline</span>
                )
              ) : (
                <>
                  {syncStatus?.online_devices ?? 0}
                  <span className="ml-1.5 text-xs font-normal text-[#94A3B8]">
                    / {syncStatus?.active_devices ?? 0} aktif
                  </span>
                </>
              )}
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
              {syncStatus?.total_synced_diagnoses ?? diagnoses.length}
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

        {/* Live Hardware Telemetry Snapshot */}
        {selectedJobDevice ? (
          <div className="mt-5">
            <HardwareTelemetryGrid
              deviceName={selectedJobDevice.device_name}
              telemetry={selectedJobDevice.latest_telemetry}
              telemetryAt={selectedJobDevice.latest_telemetry_at}
              effectiveOnline={isDeviceOnline(selectedJobDevice)}
            />
          </div>
        ) : null}

        {/* Remote Diagnosis Trigger Panel */}
        <div className="mt-5 rounded-lg border border-[#22D3EE]/40 bg-[#0A1120] p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#263859] pb-3">
            <div>
              <p className="font-mono-tabular text-xs font-medium text-[#22D3EE]">
                Eksekusi Cloud Architecture Option A · Edge Forward Chaining
              </p>
              <h3 className="mt-1 text-base font-bold text-[#F8FAFC]">
                Jalankan Diagnosis pada PC Agent
              </h3>
              <p className="mt-1 text-xs text-[#94A3B8]">
                Agent mengumpulkan telemetri CPU, RAM, disk, GPU, baterai, dan jaringan secara
                read-only lalu mengirimnya ke Supabase Edge Engine untuk dianalisis.
              </p>
            </div>
            {isAuthenticatedMode ? (
              <button
                type="button"
                disabled={startingWebsiteScan}
                onClick={() => void handleStartWebsiteScan({preferClaim: true})}
                className="inline-flex min-h-[38px] shrink-0 items-center rounded-lg border border-[#22D3EE]/50 bg-[#111C33] px-3.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#182642] disabled:opacity-50"
              >
                {startingWebsiteScan ? 'Membuat Token...' : 'Pindai PC Baru (fixit://)'}
              </button>
            ) : null}
          </div>

          {activeWebsiteScan ? <div className="mt-4">{renderWebsiteClaimBanner()}</div> : null}

          {activeDevices.length === 0 ? (
            <div className="mt-4 space-y-3 rounded-lg border border-[#263859] bg-[#111C33] p-3.5 text-xs text-[#94A3B8]">
              <p>
                Belum ada perangkat aktif. Klik <strong>Pindai PC Baru (fixit://)</strong> di atas
                atau jalankan <code className="text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
                pada komputer Windows Anda untuk menghubungkan perangkat secara otomatis.
              </p>
            </div>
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
                    disabled={isGuestMode && activeDevices.length <= 1}
                    onChange={(e) => setSelectedJobDeviceId(e.target.value)}
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-xs text-[#F8FAFC] disabled:opacity-80"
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
                  <strong>Offline</strong>. Pastikan{' '}
                  <code className="font-mono-tabular">FixIt-Diagnostic-Agent.exe</code> terbuka di
                  komputer target; permintaan yang dikirim akan dieksekusi segera setelah Agent
                  aktif kembali.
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

        {/* Live Cloud Diagnosis Job Tracker */}
        {jobs.length > 0 ? (
          <div className="mt-5 space-y-3">
            <h3 className="text-sm font-bold text-[#F8FAFC]">
              Status Antrean Job Diagnosis ({jobs.length})
            </h3>
            <div className="space-y-2.5">
              {jobs.slice(0, 6).map((job) => {
                const dev = job.device_id ? deviceLookup.get(job.device_id) : undefined;
                const meta = getJobStatusMeta(job.status);
                const canCancel =
                  job.status === 'pending' ||
                  job.status === 'waiting_for_agent' ||
                  job.status === 'claimed';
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

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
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

        {/* Optional Account Linking Card when in Guest Mode */}
        {isGuestMode ? (
          <div className="mt-6 rounded-xl border border-[#22D3EE]/30 bg-[#0D1A2D] p-5">
            {renderOptionalAuthForm(
              'Simpan Perangkat & Riwayat ke Akun FixIt (Opsional)',
              'Masuk atau daftar akun jika Anda ingin menautkan perangkat ini beserta seluruh riwayat diagnosisnya secara permanen ke akun Anda.',
              'Masuk & Tautkan Perangkat Ini',
            )}
          </div>
        ) : null}

        {/* Authenticated Registered Devices List + Optional Advanced Pairing */}
        {isAuthenticatedMode ? (
          <>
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
                  Belum ada perangkat tertaut ke akun ini. Jalankan{' '}
                  <code className="text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code> pada PC Windows
                  Anda — browser akan menautkan perangkat secara otomatis ke akun yang sedang masuk.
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
                            <span
                              className={`font-mono-tabular text-xs font-semibold ${statusClass}`}
                            >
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
                            {formatDateTime(dev.last_sync_at)} · {dev.diagnoses_count ?? 0}{' '}
                            diagnosis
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

            <details className="mt-5 rounded-lg border border-[#263859] bg-[#0A1120] p-4">
              <summary className="cursor-pointer text-xs font-semibold text-[#CBD5E1] hover:text-[#22D3EE]">
                Tautan CLI Manual (Opsional / Mode Headless)
              </summary>
              <p className="mt-2 text-xs text-[#94A3B8]">
                Untuk penggunaan standar, cukup klik dua kali{' '}
                <code className="text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>. Gunakan kode
                pairing manual di bawah hanya jika menjalankan Agent pada server atau terminal tanpa
                browser.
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
                    placeholder="Contoh: Server Lab Windows"
                    className="mt-1 min-h-[40px] w-full rounded-lg border border-[#263859] bg-[#111C33] px-3 text-xs text-[#F8FAFC] placeholder:text-[#64748B]"
                  />
                </div>
                <button
                  type="button"
                  disabled={generatingCode}
                  onClick={() => void handleGeneratePairingCode()}
                  className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-[#22D3EE]/50 bg-[#111C33] px-4 py-2 text-xs font-semibold text-[#22D3EE] hover:bg-[#182642] disabled:opacity-50"
                >
                  {generatingCode ? 'Membuat Kode...' : 'Buat Kode Pairing CLI'}
                </button>
              </div>
              {pairingCodeInfo ? (
                <div className="mt-3 space-y-2 rounded-lg border border-[#14B8A6]/40 bg-[#111C33] p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-[#CBD5E1]">Kode Pairing CLI:</span>
                    <span className="font-mono-tabular text-base font-bold tracking-widest text-[#22D3EE]">
                      {pairingCodeInfo.pairing_code}
                    </span>
                  </div>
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
            </details>
          </>
        ) : null}

        {/* Synced Diagnosis History */}
        <div className="mt-6 space-y-3 border-t border-[#263859] pt-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-[#F8FAFC]">
              Hasil Diagnosis Tersinkronisasi ({diagnoses.length})
            </h3>
            <span className="text-xs text-[#94A3B8]">
              Dianalisis oleh Forward Chaining (Cloud Edge / PC Agent)
            </span>
          </div>

          {diagnoses.length === 0 ? (
            <p className="rounded-lg border border-[#263859] bg-[#0A1120] p-4 text-xs text-[#94A3B8]">
              Belum ada diagnosis yang tersimpan. Klik <strong>Minta Diagnosis Agent</strong> di
              atas saat Agent online untuk memindai perangkat ini.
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
                      {item.risk_level ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-semibold uppercase text-[#FBBF24]">
                            Risiko: {item.risk_level}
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
