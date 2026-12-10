import {useCallback, useEffect, useRef, useState} from 'react';
import {CloudSyncSection} from '../components/CloudSyncSection';
import {DiagnosisResultView} from '../components/DiagnosisResultView';
import {useOsDetection} from '../hooks/useOsDetection';
import {
  AgentClientError,
  checkAgentHealth,
  DEFAULT_AGENT_BASE_URL,
  disconnectAgentSession,
  fetchAgentTelemetry,
  pairWithAgent,
  subscribeAgentTelemetryStream,
  triggerAgentScan,
} from '../services/agentClient';
import {ApiError, diagnoseTelemetry, fetchAgentReleases, isSafeHttpsUrl} from '../services/api';
import type {
  AgentHealthResponse,
  AgentLifecycleState,
  AgentReleaseInfo,
  CloudUser,
  DiagnosisResponse,
  HardwareSnapshot,
  SensorStatus,
} from '../types/fixit';

interface AgentPageProps {
  onOpenTools: () => void;
  onOpenManualDiagnosis?: () => void;
  cloudUser?: CloudUser | null;
  cloudAccessToken?: string | null;
  passwordRecoveryMode?: boolean;
  onClearPasswordRecovery?: () => void;
  onCloudAuthenticated?: (user: CloudUser, accessToken: string) => void;
  onCloudLoggedOut?: () => void;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || bytes < 0) return 'Ukuran tidak tersedia';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatUptime(seconds: number | null): string {
  if (seconds == null) return 'Tidak tersedia';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}h ${hours}j ${mins}m`;
  if (hours > 0) return `${hours}j ${mins}m`;
  return `${mins} menit`;
}

function formatTimestamp(isoString: string | null): string {
  if (!isoString) return 'Belum ada pembaruan';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(new Date(isoString));
  } catch {
    return isoString;
  }
}

function getLifecycleLabel(state: AgentLifecycleState): {text: string; colorClass: string} {
  switch (state) {
    case 'checking':
      return {text: 'Memeriksa Agent...', colorClass: 'text-[#22D3EE]'};
    case 'permission_denied':
      return {text: 'Izin Jaringan Lokal Browser Ditolak', colorClass: 'text-[#FB7185]'};
    case 'permission_required':
      return {text: 'Persetujuan Telemetri Diperlukan', colorClass: 'text-[#FBBF24]'};
    case 'cors_rejected':
      return {text: 'Origin Website Ditolak CORS Agent', colorClass: 'text-[#FB7185]'};
    case 'pairing_required':
      return {text: 'Pairing Diperlukan (Agent Siap)', colorClass: 'text-[#FBBF24]'};
    case 'pairing_successful':
      return {text: 'Pairing Berhasil', colorClass: 'text-[#34D399]'};
    case 'pairing_failed':
      return {text: 'Pairing Gagal', colorClass: 'text-[#FB7185]'};
    case 'auth_failed':
      return {text: 'Autentikasi Sesi Gagal / Kedaluwarsa', colorClass: 'text-[#FB7185]'};
    case 'connected':
      return {text: 'Agent Terhubung (Read-Only)', colorClass: 'text-[#34D399]'};
    case 'connecting':
      return {text: 'Menghubungkan ke Agent lokal...', colorClass: 'text-[#22D3EE]'};
    case 'scanning':
      return {text: 'Diagnosis Sedang Berjalan...', colorClass: 'text-[#22D3EE]'};
    case 'scan_completed':
      return {text: 'Diagnosis Selesai · Hasil Tersedia', colorClass: 'text-[#34D399]'};
    case 'telemetry_failed':
      return {text: 'Pengambilan Telemetri Gagal', colorClass: 'text-[#FB7185]'};
    case 'unreachable':
      return {text: 'Agent Tidak Dapat Dijangkau', colorClass: 'text-[#FB7185]'};
    case 'connection_failed':
      return {text: 'Koneksi Agent Gagal', colorClass: 'text-[#FB7185]'};
    case 'scan_failed':
      return {text: 'Pemindaian Diagnosis Gagal', colorClass: 'text-[#FB7185]'};
    case 'disconnected':
      return {text: 'Koneksi Agent Terputus', colorClass: 'text-[#FBBF24]'};
    case 'not_running':
    default:
      return {text: 'Agent Tidak Berjalan', colorClass: 'text-[#94A3B8]'};
  }
}

function getSensorLabel(status: SensorStatus): {label: string; colorClass: string} {
  switch (status) {
    case 'normal':
      return {label: 'Normal', colorClass: 'text-[#34D399]'};
    case 'warning':
      return {label: 'Peringatan', colorClass: 'text-[#FBBF24]'};
    case 'critical':
      return {label: 'Kritis', colorClass: 'text-[#FB7185]'};
    case 'unsupported':
      return {label: 'Tidak Didukung', colorClass: 'text-[#94A3B8]'};
    case 'unknown':
    default:
      return {label: 'Tidak Diketahui', colorClass: 'text-[#94A3B8]'};
  }
}

function getBarColor(status: SensorStatus): string {
  if (status === 'critical') return 'bg-[#FB7185]';
  if (status === 'warning') return 'bg-[#FBBF24]';
  return 'bg-[#14B8A6]';
}

export function AgentPage({
  onOpenTools,
  onOpenManualDiagnosis,
  cloudUser = null,
  cloudAccessToken = null,
  passwordRecoveryMode = false,
  onClearPasswordRecovery,
  onCloudAuthenticated,
  onCloudLoggedOut,
}: AgentPageProps) {
  const detectedOs = useOsDetection();

  // Release / Download state
  const [releaseInfo, setReleaseInfo] = useState<AgentReleaseInfo | null>(null);
  const [releaseLoading, setReleaseLoading] = useState<boolean>(true);
  const [releaseError, setReleaseError] = useState<string | null>(null);

  // Agent connection & pairing state (session token stored only in React memory)
  const [lifecycle, setLifecycle] = useState<AgentLifecycleState>('checking');
  const [agentHealth, setAgentHealth] = useState<AgentHealthResponse | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<string>('');
  const [consentGranted, setConsentGranted] = useState<boolean>(false);
  const [connectionMessage, setConnectionMessage] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [checkingStatus, setCheckingStatus] = useState<boolean>(false);

  // Live hardware telemetry state
  const [telemetry, setTelemetry] = useState<HardwareSnapshot | null>(null);
  const [streamWarning, setStreamWarning] = useState<string | null>(null);

  // Scan & Expert System Diagnosis state
  const [saveHistory, setSaveHistory] = useState<boolean>(true);
  const [scanProgressMsg, setScanProgressMsg] = useState<string | null>(null);
  const [diagnosisResult, setDiagnosisResult] = useState<DiagnosisResponse | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  const resultRef = useRef<HTMLDivElement | null>(null);
  const downloadSectionRef = useRef<HTMLElement | null>(null);
  const sessionTokenRef = useRef<string | null>(null);

  useEffect(() => {
    sessionTokenRef.current = sessionToken;
  }, [sessionToken]);

  const loadReleases = useCallback(async (refresh = false) => {
    setReleaseLoading(true);
    setReleaseError(null);
    try {
      const info = await fetchAgentReleases(refresh);
      setReleaseInfo(info);
    } catch (err) {
      setReleaseError(
        err instanceof ApiError ? err.message : 'Gagal memeriksa informasi rilis GitHub.',
      );
    } finally {
      setReleaseLoading(false);
    }
  }, []);

  const probeAgentHealth = useCallback(async () => {
    setCheckingStatus(true);
    setConnectionError(null);
    if (!sessionTokenRef.current) {
      setLifecycle('checking');
    }
    try {
      const health = await checkAgentHealth(DEFAULT_AGENT_BASE_URL);
      setAgentHealth(health);
      setConnectionMessage(
        `Agent lokal v${health.agent_version} terdeteksi siap pada 127.0.0.1:47200 (${health.os_family}). Masukkan Kode Pairing & setujui izin telemetri untuk melanjutkan.`,
      );
      if (!sessionTokenRef.current) {
        setLifecycle('pairing_required');
      }
    } catch (err) {
      setAgentHealth(null);
      setSessionToken(null);
      setTelemetry(null);
      if (err instanceof AgentClientError) {
        if (err.reason === 'permission_denied') {
          setLifecycle('permission_denied');
          setConnectionError(err.message);
          setConnectionMessage(null);
        } else if (err.reason === 'cors_rejected') {
          setLifecycle('cors_rejected');
          setConnectionError(
            `${err.message} Origin website ini (${window.location.origin}) belum diizinkan oleh FixIt Agent lokal. Perbarui Agent ke v1.1.0+ atau set FIXIT_AGENT_ALLOWED_ORIGINS=${window.location.origin}.`,
          );
          setConnectionMessage(null);
        } else if (err.reason === 'not_running') {
          setLifecycle('not_running');
          setConnectionError(err.message);
          setConnectionMessage(null);
        } else if (err.reason === 'unreachable') {
          setLifecycle('unreachable');
          setConnectionError(err.message);
          setConnectionMessage(null);
        } else if (err.reason === 'unauthorized') {
          setLifecycle('auth_failed');
          setConnectionError(err.message);
          setConnectionMessage(null);
        } else {
          setLifecycle('connection_failed');
          setConnectionError(err.message);
          setConnectionMessage(null);
        }
      } else {
        setLifecycle('not_running');
        setConnectionMessage('FixIt Diagnostic Agent belum berjalan di perangkat ini.');
      }
    } finally {
      setCheckingStatus(false);
    }
  }, []);

  useEffect(() => {
    void loadReleases(false);
    void probeAgentHealth();
  }, [loadReleases, probeAgentHealth]);

  // Subscribe to SSE telemetry stream (with automatic loopback fetch polling fallback) when paired
  useEffect(() => {
    if (!sessionToken) {
      return;
    }

    let cancelled = false;
    setStreamWarning(null);

    void fetchAgentTelemetry(sessionToken)
      .then((initialSnap) => {
        if (!cancelled) {
          setTelemetry(initialSnap);
          setLifecycle((prev) =>
            prev === 'scanning' || prev === 'scan_completed' ? prev : 'connected',
          );
        }
      })
      .catch((err) => {
        if (!cancelled) {
          if (err instanceof AgentClientError && err.reason === 'unauthorized') {
            setSessionToken(null);
            setLifecycle('auth_failed');
            setConnectionError(err.message);
            return;
          }
          setStreamWarning('Gagal mengambil pembacaan awal telemetri dari Agent.');
        }
      });

    const unsubscribe = subscribeAgentTelemetryStream({
      sessionToken,
      onTelemetry: (snapshot) => {
        if (!cancelled) {
          setTelemetry(snapshot);
          setStreamWarning(null);
          setLifecycle((prev) =>
            prev === 'scanning' || prev === 'scan_completed' ? prev : 'connected',
          );
        }
      },
      onError: (err) => {
        if (!cancelled) {
          if (err?.reason === 'unauthorized') {
            setSessionToken(null);
            setLifecycle('auth_failed');
            setConnectionError(err.message);
            return;
          }
          setStreamWarning(
            err?.message ??
              'Pengambilan telemetri dari Agent lokal terganggu. Periksa apakah FixIt Diagnostic Agent masih berjalan.',
          );
          setLifecycle('telemetry_failed');
        }
      },
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionToken]);

  const handlePair = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setConnectionError(null);
    setConnectionMessage(null);

    if (!pairingCode.trim()) {
      setLifecycle(agentHealth ? 'pairing_failed' : 'not_running');
      setConnectionError('Masukkan Kode Pairing yang tampil di jendela FixIt Diagnostic Agent.');
      return;
    }
    if (!consentGranted) {
      setLifecycle(agentHealth ? 'permission_required' : 'not_running');
      setConnectionError('Centang kotak persetujuan terlebih dahulu sebelum menghubungkan Agent.');
      return;
    }

    setLifecycle('connecting');
    try {
      const res = await pairWithAgent({
        pairingCode: pairingCode.trim(),
        consentGranted: true,
      });
      setSessionToken(res.session_token);
      setLifecycle('pairing_successful');
      setConnectionMessage(res.message);
      setPairingCode('');
    } catch (err) {
      if (err instanceof AgentClientError) {
        if (err.reason === 'cors_rejected') {
          setLifecycle('cors_rejected');
        } else if (err.reason === 'permission_denied') {
          setLifecycle('permission_denied');
        } else if (err.reason === 'unauthorized') {
          setLifecycle('auth_failed');
        } else if (err.reason === 'not_running') {
          setLifecycle('not_running');
        } else if (err.reason === 'unreachable') {
          setLifecycle('unreachable');
        } else {
          setLifecycle('pairing_failed');
        }
        setConnectionError(err.message);
      } else {
        setLifecycle('pairing_failed');
        setConnectionError('Gagal melakukan pairing dengan Agent lokal.');
      }
    }
  };

  const handleDisconnect = async () => {
    if (sessionToken) {
      try {
        await disconnectAgentSession(sessionToken);
      } catch {
        // Tetap bersihkan state sisi web apabila Agent sudah ditutup
      }
    }
    setSessionToken(null);
    setTelemetry(null);
    setStreamWarning(null);
    setLifecycle('disconnected');
    setConnectionMessage('Koneksi ke FixIt Diagnostic Agent telah diputus.');
  };

  const handleReconnect = async () => {
    setSessionToken(null);
    setTelemetry(null);
    await probeAgentHealth();
  };

  const handleStartDiagnosticScan = async () => {
    if (!sessionToken || !consentGranted) {
      setScanError('Hubungkan Agent dan pastikan persetujuan telemetri aktif sebelum memindai.');
      return;
    }

    setScanError(null);
    setDiagnosisResult(null);
    setLifecycle('scanning');
    setScanProgressMsg('1/3 Mengambil snapshot sensor perangkat keras terbaru dari Agent...');

    try {
      const scanData = await triggerAgentScan(sessionToken);
      setTelemetry(scanData.snapshot);
      setScanProgressMsg('2/3 Memetakan telemetri ke fakta gejala Forward Chaining...');

      const diagnosis = await diagnoseTelemetry({
        consentGranted: true,
        saveHistory,
        telemetry: scanData.snapshot,
      });

      setScanProgressMsg('3/3 Evaluasi aturan Forward Chaining selesai.');
      setDiagnosisResult(diagnosis);
      setLifecycle('scan_completed');

      window.setTimeout(() => {
        resultRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'});
      }, 60);
    } catch (err) {
      setScanProgressMsg(null);
      if (err instanceof AgentClientError) {
        if (err.reason === 'unauthorized') {
          setSessionToken(null);
          setLifecycle('auth_failed');
        } else {
          setLifecycle('telemetry_failed');
        }
        setScanError(err.message);
      } else if (err instanceof ApiError) {
        setLifecycle('scan_failed');
        setScanError(err.message);
      } else {
        setLifecycle('scan_failed');
        setScanError('Pemindaian gagal diproses. Periksa koneksi ke Agent lokal.');
      }
    }
  };

  const lifecycleBadge = getLifecycleLabel(lifecycle);
  const isConnected =
    Boolean(sessionToken) &&
    (lifecycle === 'pairing_successful' ||
      lifecycle === 'connected' ||
      lifecycle === 'scanning' ||
      lifecycle === 'scan_completed' ||
      lifecycle === 'scan_failed' ||
      lifecycle === 'telemetry_failed');
  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'https://fixit-ten-orcin.vercel.app';
  const isHttpsProduction = typeof window !== 'undefined' && window.location.protocol === 'https:';

  return (
    <div className="space-y-10">
      {/* Header */}
      <div className="border-b border-[#263859] pb-6">
        <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
          FixIt Diagnostic Agent · Diagnosis Lokal & Sinkronisasi Cloud
        </p>
        <h1 className="mt-2 text-2xl font-bold text-[#F8FAFC] sm:text-3xl">
          Agent Diagnostik & Pemantauan Perangkat Keras
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[#CBD5E1]">
          FixIt Diagnostic Agent menjalankan pengumpulan telemetri dan mesin aturan Forward Chaining
          secara lokal di komputer Anda, lalu menyinkronkan hasilnya melalui HTTPS ke Dashboard
          Cloud ini—atau dapat dipantau langsung secara lokal pada{' '}
          <code className="font-mono-tabular text-[#22D3EE]">127.0.0.1:47200</code>.
        </p>
      </div>

      {/* 0. Cloud Sync Device Hub (Primary Production Integration — No Localhost Required) */}
      {onCloudAuthenticated && onCloudLoggedOut ? (
        <CloudSyncSection
          cloudUser={cloudUser}
          cloudAccessToken={cloudAccessToken}
          passwordRecoveryMode={passwordRecoveryMode}
          onClearPasswordRecovery={onClearPasswordRecovery}
          onAuthenticated={onCloudAuthenticated}
          onLoggedOut={onCloudLoggedOut}
          onOpenTools={onOpenTools}
        />
      ) : null}

      {/* A. Connection Management & Pairing (Direct Local Loopback Mode) */}
      <section
        aria-labelledby="connection-heading"
        className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#263859] pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
              <span>Status Koneksi:</span>
              <strong className={lifecycleBadge.colorClass}>{lifecycleBadge.text}</strong>
              {agentHealth ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>v{agentHealth.agent_version}</span>
                  <span aria-hidden="true">·</span>
                  <span>OS: {agentHealth.os_family}</span>
                </>
              ) : null}
            </div>
            <h2 id="connection-heading" className="mt-2 text-lg font-bold text-[#F8FAFC]">
              Manajemen Koneksi & Pairing Lokal
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={checkingStatus}
              onClick={() => void probeAgentHealth()}
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-semibold text-[#F1F5F9] whitespace-nowrap shrink-0 hover:border-[#22D3EE] disabled:opacity-50"
            >
              {checkingStatus ? 'Memeriksa...' : 'Coba Hubungkan Ulang'}
            </button>

            {isConnected ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleReconnect()}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#CBD5E1] whitespace-nowrap shrink-0 hover:border-[#22D3EE]"
                >
                  Hubungkan Ulang
                </button>
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#FB7185] whitespace-nowrap shrink-0 hover:bg-[#1E1424]"
                >
                  Putuskan Koneksi
                </button>
              </>
            ) : null}
          </div>
        </div>

        {connectionMessage ? (
          <p className="mt-4 text-sm text-[#CBD5E1]">{connectionMessage}</p>
        ) : null}

        {connectionError ? (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-3 text-sm text-[#FB7185]"
          >
            {connectionError}
          </div>
        ) : null}

        {lifecycle === 'not_running' ||
        lifecycle === 'unreachable' ||
        lifecycle === 'permission_denied' ||
        lifecycle === 'cors_rejected' ||
        lifecycle === 'connection_failed' ||
        lifecycle === 'auth_failed' ||
        lifecycle === 'permission_required' ? (
          <div className="mt-4 space-y-3 rounded-lg border border-[#FBBF24]/40 bg-[#0A1120] p-4 text-xs leading-relaxed text-[#CBD5E1]">
            <p className="font-semibold text-[#FBBF24]">Panduan Koneksi Agent Lokal dari Browser</p>
            <p>
              Server Vercel berjalan di cloud dan <strong>tidak</strong> menjalankan maupun
              mengakses <code className="font-mono-tabular text-[#22D3EE]">127.0.0.1:47200</code>{' '}
              secara jarak jauh. FixIt Diagnostic Agent harus dijalankan langsung di komputer
              Windows/Linux/macOS yang sedang Anda pakai membuka website ini.
            </p>
            <ol className="space-y-1.5 pl-1">
              <li>
                1. Unduh dan jalankan{' '}
                <code className="font-mono-tabular text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
                versi terbaru (v1.1.0+, atau{' '}
                <code className="font-mono-tabular">python -m agent.main</code>) hingga tampil
                status <strong>BERJALAN</strong> dan Kode Pairing 6 karakter.
              </li>
              <li>
                2. Verifikasi di PowerShell Windows:{' '}
                <code className="font-mono-tabular text-[#E2E8F0]">
                  Test-NetConnection 127.0.0.1 -Port 47200
                </code>{' '}
                harus bernilai{' '}
                <code className="font-mono-tabular text-[#34D399]">TcpTestSucceeded : True</code>,
                dan{' '}
                <code className="font-mono-tabular text-[#E2E8F0]">
                  Invoke-RestMethod http://127.0.0.1:47200/api/v1/health
                </code>{' '}
                harus mengembalikan <code className="font-mono-tabular">status: ready</code>.
              </li>
              {isHttpsProduction ? (
                <li>
                  3. Karena website ini menggunakan HTTPS, klik <strong>Izinkan / Allow</strong>{' '}
                  saat Chrome/Edge menampilkan prompt izin <em>Local network access</em> (atau buka
                  pengaturan ikon gembok situs → <strong>Local network / Jaringan lokal</strong>).
                  Agent v1.1.0+ sudah mengizinkan{' '}
                  <code className="font-mono-tabular text-[#22D3EE]">{currentOrigin}</code> secara
                  bawaan; untuk domain lain atur variabel{' '}
                  <code className="font-mono-tabular text-[#22D3EE]">
                    FIXIT_AGENT_ALLOWED_ORIGINS={currentOrigin}
                  </code>{' '}
                  atau gunakan flag{' '}
                  <code className="font-mono-tabular text-[#22D3EE]">
                    --allowed-origin {currentOrigin}
                  </code>{' '}
                  (khusus v1.1.0+).
                </li>
              ) : null}
            </ol>
            <div className="flex flex-wrap gap-3 pt-1">
              <button
                type="button"
                onClick={() =>
                  downloadSectionRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'})
                }
                className="inline-flex min-h-[38px] items-center rounded-lg border border-[#22D3EE]/50 bg-[#111C33] px-3 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#182642]"
              >
                Lihat Panduan Unduh & Instalasi
              </button>
              {onOpenManualDiagnosis ? (
                <button
                  type="button"
                  onClick={onOpenManualDiagnosis}
                  className="inline-flex min-h-[38px] items-center rounded-lg border border-[#263859] bg-[#111C33] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
                >
                  Atau Gunakan Diagnosis Gejala Manual
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {!isConnected ? (
          <form onSubmit={handlePair} className="mt-5 space-y-4">
            <div className="grid gap-4 md:grid-cols-12 md:items-end">
              <div className="md:col-span-5">
                <label
                  htmlFor="pairing-code-input"
                  className="block text-xs font-medium text-[#CBD5E1]"
                >
                  Kode Pairing (tampil di jendela FixIt Diagnostic Agent)
                </label>
                <input
                  id="pairing-code-input"
                  type="text"
                  maxLength={12}
                  value={pairingCode}
                  onChange={(e) => setPairingCode(e.target.value.toUpperCase())}
                  placeholder="Contoh: 7K4M9P"
                  className="mt-1.5 min-h-[44px] w-full rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 font-mono-tabular text-sm uppercase tracking-wider text-[#F8FAFC] placeholder:normal-case placeholder:tracking-normal placeholder:text-[#64748B] focus:border-[#22D3EE]"
                />
              </div>

              <div className="md:col-span-4">
                <button
                  type="submit"
                  disabled={lifecycle === 'connecting'}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#06B6D4] px-5 py-2.5 text-sm font-semibold text-[#04121E] whitespace-nowrap transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
                >
                  {lifecycle === 'connecting' ? 'Menghubungkan...' : 'Hubungkan Agent'}
                </button>
              </div>
            </div>

            <label
              htmlFor="agent-consent-checkbox"
              className="flex min-h-[44px] items-start gap-3 text-xs leading-relaxed text-[#CBD5E1]"
            >
              <input
                id="agent-consent-checkbox"
                type="checkbox"
                checked={consentGranted}
                onChange={(e) => setConsentGranted(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-[#3B527E] bg-[#0A1120] accent-[#06B6D4]"
              />
              <span>
                Saya menyetujui Agent membaca metrik perangkat keras secara baca-saja (CPU, RAM,
                disk, GPU, baterai, jaringan, info OS) dan mengirimkannya ke backend FixIt untuk
                diagnosis. Tidak ada berkas pribadi, kata sandi, atau cookie yang dikumpulkan.
              </span>
            </label>
          </form>
        ) : (
          <div className="mt-5 flex flex-col justify-between gap-4 rounded-lg border border-[#14B8A6]/40 bg-[#0D212F] p-4 sm:flex-row sm:items-center">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-[#F8FAFC]">
                Siap Memindai Perangkat dengan Mesin Aturan Forward Chaining
              </p>
              <label
                htmlFor="agent-save-history-toggle"
                className="inline-flex items-center gap-2 text-xs text-[#CBD5E1]"
              >
                <input
                  id="agent-save-history-toggle"
                  type="checkbox"
                  checked={saveHistory}
                  onChange={(e) => setSaveHistory(e.target.checked)}
                  className="h-4 w-4 rounded border-[#3B527E] bg-[#0A1120] accent-[#06B6D4]"
                />
                <span>Simpan hasil pemindaian ke riwayat diagnosis</span>
              </label>
            </div>

            <button
              type="button"
              disabled={lifecycle === 'scanning'}
              onClick={() => void handleStartDiagnosticScan()}
              className="inline-flex min-h-[48px] items-center justify-center rounded-lg bg-[#06B6D4] px-6 py-3 text-sm font-semibold text-[#04121E] whitespace-nowrap shrink-0 transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
            >
              {lifecycle === 'scanning' ? 'Memindai...' : 'Mulai Pemindaian Diagnosis'}
            </button>
          </div>
        )}

        {scanProgressMsg ? (
          <p aria-live="polite" className="mt-3 font-mono-tabular text-xs text-[#22D3EE]">
            {scanProgressMsg}
          </p>
        ) : null}

        {scanError ? (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-3 text-sm text-[#FB7185]"
          >
            {scanError}
          </div>
        ) : null}
      </section>

      {/* B. Live Hardware Monitoring Dashboard */}
      <section aria-labelledby="live-monitor-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <h2 id="live-monitor-heading" className="text-xl font-bold text-[#F8FAFC]">
              Pemantauan Perangkat Keras Real-Time
            </h2>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Pembaruan otomatis setiap 2,5 detik melalui aliran lokal Server-Sent Events (SSE).
            </p>
          </div>
          <span className="font-mono-tabular text-xs text-[#22D3EE]">
            Terakhir diperbarui: {formatTimestamp(telemetry?.collected_at ?? null)}
          </span>
        </div>

        {streamWarning ? (
          <div
            role="alert"
            className="rounded-lg border border-[#FBBF24]/50 bg-[#111C33] px-4 py-3 text-xs text-[#FBBF24]"
          >
            {streamWarning}
          </div>
        ) : null}

        {!telemetry ? (
          <div className="rounded-xl border border-[#263859] bg-[#111C33] p-6 text-sm text-[#94A3B8]">
            {isConnected
              ? 'Menunggu snapshot awal dari FixIt Diagnostic Agent...'
              : 'Hubungkan FixIt Diagnostic Agent lokal terlebih dahulu untuk melihat data CPU, RAM, penyimpanan, GPU, baterai, dan jaringan secara langsung.'}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {/* 1. CPU */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F8FAFC]">CPU (Prosesor)</h3>
                <span
                  className={`font-mono-tabular text-xs font-semibold ${getSensorLabel(telemetry.cpu.status).colorClass}`}
                >
                  {getSensorLabel(telemetry.cpu.status).label}
                </span>
              </div>
              <p className="mt-1 truncate text-xs text-[#94A3B8]">
                {telemetry.cpu.processor_name ?? 'Nama prosesor tidak tersedia'}
              </p>
              <div className="mt-4 flex items-baseline justify-between">
                <span className="font-mono-tabular text-2xl font-bold text-[#F8FAFC]">
                  {telemetry.cpu.utilization_percent != null
                    ? `${telemetry.cpu.utilization_percent.toFixed(1)}%`
                    : 'Tidak didukung'}
                </span>
                <span className="font-mono-tabular text-xs text-[#CBD5E1]">
                  {telemetry.cpu.temperature_celsius != null
                    ? `${telemetry.cpu.temperature_celsius.toFixed(1)}°C`
                    : 'Suhu: Tidak didukung'}
                </span>
              </div>
              {telemetry.cpu.utilization_percent != null ? (
                <div className="mt-2 h-2 w-full overflow-hidden rounded-sm bg-[#0A1120]">
                  <div
                    className={`h-full ${getBarColor(telemetry.cpu.status)}`}
                    style={{width: `${Math.min(100, telemetry.cpu.utilization_percent)}%`}}
                  />
                </div>
              ) : null}
              <dl className="mt-4 space-y-1.5 border-t border-[#263859] pt-3 text-xs text-[#CBD5E1]">
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Inti Fisik / Logis</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.cpu.physical_cores ?? '-'} / {telemetry.cpu.logical_cores ?? '-'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Frekuensi</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.cpu.frequency_mhz != null
                      ? `${telemetry.cpu.frequency_mhz.toFixed(0)} MHz`
                      : 'Tidak tersedia'}
                  </dd>
                </div>
              </dl>
            </article>

            {/* 2. RAM */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F8FAFC]">RAM (Memori)</h3>
                <span
                  className={`font-mono-tabular text-xs font-semibold ${getSensorLabel(telemetry.ram.status).colorClass}`}
                >
                  {getSensorLabel(telemetry.ram.status).label}
                </span>
              </div>
              <p className="mt-1 text-xs text-[#94A3B8]">Kapasitas memori fisik utama</p>
              <div className="mt-4 flex items-baseline justify-between">
                <span className="font-mono-tabular text-2xl font-bold text-[#F8FAFC]">
                  {telemetry.ram.utilization_percent != null
                    ? `${telemetry.ram.utilization_percent.toFixed(1)}%`
                    : 'Tidak didukung'}
                </span>
                <span className="font-mono-tabular text-xs text-[#CBD5E1]">
                  {telemetry.ram.total_gb != null
                    ? `Total ${telemetry.ram.total_gb.toFixed(2)} GB`
                    : '-'}
                </span>
              </div>
              {telemetry.ram.utilization_percent != null ? (
                <div className="mt-2 h-2 w-full overflow-hidden rounded-sm bg-[#0A1120]">
                  <div
                    className={`h-full ${getBarColor(telemetry.ram.status)}`}
                    style={{width: `${Math.min(100, telemetry.ram.utilization_percent)}%`}}
                  />
                </div>
              ) : null}
              <dl className="mt-4 space-y-1.5 border-t border-[#263859] pt-3 text-xs text-[#CBD5E1]">
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Terpakai</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.ram.used_gb != null ? `${telemetry.ram.used_gb.toFixed(2)} GB` : '-'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Tersedia</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.ram.available_gb != null
                      ? `${telemetry.ram.available_gb.toFixed(2)} GB`
                      : '-'}
                  </dd>
                </div>
              </dl>
            </article>

            {/* 3. Storage */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F8FAFC]">Penyimpanan Utama</h3>
                <span
                  className={`font-mono-tabular text-xs font-semibold ${getSensorLabel(telemetry.storage.status).colorClass}`}
                >
                  {getSensorLabel(telemetry.storage.status).label}
                </span>
              </div>
              <p className="mt-1 truncate text-xs text-[#94A3B8]">
                {telemetry.storage.disk_model ?? `Partisi ${telemetry.storage.mount_point}`}
              </p>
              <div className="mt-4 flex items-baseline justify-between">
                <span className="font-mono-tabular text-2xl font-bold text-[#F8FAFC]">
                  {telemetry.storage.utilization_percent != null
                    ? `${telemetry.storage.utilization_percent.toFixed(1)}%`
                    : 'Tidak didukung'}
                </span>
                <span className="font-mono-tabular text-xs text-[#CBD5E1]">
                  {telemetry.storage.total_gb != null
                    ? `Total ${telemetry.storage.total_gb.toFixed(1)} GB`
                    : '-'}
                </span>
              </div>
              {telemetry.storage.utilization_percent != null ? (
                <div className="mt-2 h-2 w-full overflow-hidden rounded-sm bg-[#0A1120]">
                  <div
                    className={`h-full ${getBarColor(telemetry.storage.status)}`}
                    style={{width: `${Math.min(100, telemetry.storage.utilization_percent)}%`}}
                  />
                </div>
              ) : null}
              <dl className="mt-4 space-y-1.5 border-t border-[#263859] pt-3 text-xs text-[#CBD5E1]">
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Terpakai</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.storage.used_gb != null
                      ? `${telemetry.storage.used_gb.toFixed(2)} GB`
                      : '-'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Tersisa</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.storage.available_gb != null
                      ? `${telemetry.storage.available_gb.toFixed(2)} GB`
                      : '-'}
                  </dd>
                </div>
              </dl>
            </article>

            {/* 4. GPU */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F8FAFC]">GPU (Grafis)</h3>
                <span
                  className={`font-mono-tabular text-xs font-semibold ${getSensorLabel(telemetry.gpu.status).colorClass}`}
                >
                  {getSensorLabel(telemetry.gpu.status).label}
                </span>
              </div>
              <p className="mt-1 truncate text-xs text-[#94A3B8]">
                {telemetry.gpu.name ?? 'Sensor GPU tidak terdeteksi'}
              </p>
              <dl className="mt-4 space-y-2 border-t border-[#263859] pt-3 text-xs text-[#CBD5E1]">
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Utilisasi GPU</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.gpu.utilization_percent != null
                      ? `${telemetry.gpu.utilization_percent.toFixed(1)}%`
                      : 'Tidak didukung'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Suhu GPU</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.gpu.temperature_celsius != null
                      ? `${telemetry.gpu.temperature_celsius.toFixed(1)}°C`
                      : 'Tidak didukung'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Memori Khusus (VRAM)</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.gpu.dedicated_memory_gb != null
                      ? `${telemetry.gpu.dedicated_memory_gb.toFixed(2)} GB`
                      : 'Tidak tersedia'}
                  </dd>
                </div>
              </dl>
            </article>

            {/* 5. Battery */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F8FAFC]">Baterai & Daya</h3>
                <span
                  className={`font-mono-tabular text-xs font-semibold ${getSensorLabel(telemetry.battery.status).colorClass}`}
                >
                  {getSensorLabel(telemetry.battery.status).label}
                </span>
              </div>
              <p className="mt-1 text-xs text-[#94A3B8]">
                {telemetry.battery.present
                  ? telemetry.battery.charging
                    ? 'Sedang mengisi daya (AC terpasang)'
                    : 'Menggunakan daya baterai'
                  : 'Baterai tidak terdeteksi / PC desktop'}
              </p>
              <dl className="mt-4 space-y-2 border-t border-[#263859] pt-3 text-xs text-[#CBD5E1]">
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Kapasitas Saat Ini</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.battery.percent != null
                      ? `${telemetry.battery.percent.toFixed(0)}%`
                      : 'Tidak didukung'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Kesehatan Baterai</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.battery.health_percent != null
                      ? `${telemetry.battery.health_percent.toFixed(1)}% (${getSensorLabel(telemetry.battery.health_status).label})`
                      : 'Tidak didukung'}
                  </dd>
                </div>
              </dl>
            </article>

            {/* 6. Network */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F8FAFC]">Jaringan</h3>
                <span
                  className={`font-mono-tabular text-xs font-semibold ${getSensorLabel(telemetry.network.status).colorClass}`}
                >
                  {telemetry.network.connected ? 'Terhubung' : 'Terputus'}
                </span>
              </div>
              <p className="mt-1 truncate text-xs text-[#94A3B8]">
                Adapter aktif: {telemetry.network.active_adapter ?? 'Tidak ada'}
              </p>
              <dl className="mt-4 space-y-2 border-t border-[#263859] pt-3 text-xs text-[#CBD5E1]">
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Aktivitas Unduh (Download)</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.network.download_kbps != null
                      ? `${telemetry.network.download_kbps.toFixed(1)} KB/s`
                      : 'Tidak didukung'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-[#94A3B8]">Aktivitas Unggah (Upload)</dt>
                  <dd className="font-mono-tabular">
                    {telemetry.network.upload_kbps != null
                      ? `${telemetry.network.upload_kbps.toFixed(1)} KB/s`
                      : 'Tidak didukung'}
                  </dd>
                </div>
              </dl>
            </article>

            {/* 7. System Info (full span on lg) */}
            <article className="rounded-xl border border-[#263859] bg-[#111C33] p-5 md:col-span-2 lg:col-span-3">
              <h3 className="text-sm font-bold text-[#F8FAFC]">Informasi Sistem Operasi</h3>
              <dl className="mt-3 grid gap-4 text-xs sm:grid-cols-2 lg:grid-cols-5">
                <div>
                  <dt className="text-[#94A3B8]">Sistem Operasi</dt>
                  <dd className="mt-1 font-semibold text-[#F8FAFC]">{telemetry.system.os_name}</dd>
                </div>
                <div className="lg:col-span-2">
                  <dt className="text-[#94A3B8]">Versi OS</dt>
                  <dd className="mt-1 truncate font-mono-tabular text-[#E2E8F0]">
                    {telemetry.system.os_version}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#94A3B8]">Hostname & Arsitektur</dt>
                  <dd className="mt-1 font-mono-tabular text-[#E2E8F0]">
                    {telemetry.system.hostname} · {telemetry.system.architecture}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#94A3B8]">Waktu Nyala (Uptime)</dt>
                  <dd className="mt-1 font-mono-tabular text-[#22D3EE]">
                    {formatUptime(telemetry.system.uptime_seconds)}
                  </dd>
                </div>
              </dl>
            </article>
          </div>
        )}
      </section>

      {/* C. Diagnosis Result from Telemetry */}
      {diagnosisResult ? (
        <div ref={resultRef} className="scroll-mt-20">
          <DiagnosisResultView
            result={diagnosisResult}
            onResetDiagnosis={() => {
              setDiagnosisResult(null);
              setScanProgressMsg(null);
            }}
            onOpenTools={onOpenTools}
          />
        </div>
      ) : null}

      {/* D. Download & Installation Section (GitHub Releases) */}
      <section
        ref={downloadSectionRef}
        aria-labelledby="download-agent-heading"
        className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#263859] pb-4">
          <div>
            <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
              Distribusi Resmi · GitHub Releases
            </p>
            <h2 id="download-agent-heading" className="mt-1 text-xl font-bold text-[#F8FAFC]">
              Unduh FixIt Diagnostic Agent
            </h2>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Sistem operasi browser terdeteksi:{' '}
              <strong className="text-[#E2E8F0]">
                {detectedOs ? detectedOs.toUpperCase() : 'Tidak diketahui'}
              </strong>{' '}
              · Versi Agent:{' '}
              <strong className="text-[#E2E8F0]">v{releaseInfo?.version ?? '1.1.0'}</strong>
            </p>
          </div>

          <button
            type="button"
            disabled={releaseLoading}
            onClick={() => void loadReleases(true)}
            className="inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE] disabled:opacity-50"
          >
            {releaseLoading ? 'Memeriksa Rilis...' : 'Segarkan Status Rilis'}
          </button>
        </div>

        {releaseLoading ? (
          <div className="mt-5 h-28 animate-pulse rounded-lg border border-[#263859] bg-[#0A1120]" />
        ) : releaseError ? (
          <div
            role="alert"
            className="mt-5 rounded-lg border border-[#FB7185]/40 bg-[#0A1120] p-4 text-sm text-[#FB7185]"
          >
            {releaseError}
          </div>
        ) : (
          <div className="mt-5 space-y-6">
            <div className="grid gap-4 lg:grid-cols-3">
              {/* Windows Card */}
              <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-4 lg:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-bold text-[#F8FAFC]">
                    Windows 10 & Windows 11 (64-bit)
                  </h3>
                  <span className="font-mono-tabular text-xs text-[#14B8A6]">
                    Target Utama · Tanpa perlu instal Python
                  </span>
                </div>

                <p className="mt-2 text-xs leading-relaxed text-[#CBD5E1]">
                  {releaseInfo?.status_message}
                </p>

                {releaseInfo?.published &&
                (releaseInfo.windows_installer || releaseInfo.windows_portable) ? (
                  <div className="mt-4 flex flex-wrap gap-3">
                    {releaseInfo.windows_installer &&
                    isSafeHttpsUrl(releaseInfo.windows_installer.download_url) ? (
                      <a
                        href={releaseInfo.windows_installer.download_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-xs font-semibold text-[#04121E] hover:bg-[#22D3EE]"
                      >
                        Unduh {releaseInfo.windows_installer.name} (
                        {formatBytes(releaseInfo.windows_installer.size_bytes)})
                      </a>
                    ) : null}

                    {releaseInfo.windows_portable &&
                    isSafeHttpsUrl(releaseInfo.windows_portable.download_url) ? (
                      <a
                        href={releaseInfo.windows_portable.download_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#22D3EE]/60 bg-[#111C33] px-4 py-2 text-xs font-semibold text-[#22D3EE] hover:bg-[#182642]"
                      >
                        Unduh Portable {releaseInfo.windows_portable.name} (
                        {formatBytes(releaseInfo.windows_portable.size_bytes)})
                      </a>
                    ) : null}
                  </div>
                ) : (
                  <div className="mt-4 space-y-3 rounded-lg border border-[#263859] bg-[#111C33] p-4 text-xs text-[#CBD5E1]">
                    <p className="font-semibold text-[#FBBF24]">
                      Berkas .exe belum dipublikasikan pada GitHub Releases
                    </p>
                    <p>
                      FixIt tidak menampilkan tautan unduhan palsu. Untuk menerbitkan
                      <code className="mx-1 font-mono-tabular text-[#22D3EE]">
                        FixIt-Diagnostic-Agent-Setup.exe
                      </code>
                      dan
                      <code className="mx-1 font-mono-tabular text-[#22D3EE]">
                        FixIt-Diagnostic-Agent.exe
                      </code>
                      , jalankan GitHub Actions workflow pada tag rilis (contoh{' '}
                      <code className="font-mono-tabular">v1.0.0</code>) atau jalankan{' '}
                      <code className="font-mono-tabular">agent\build_windows.bat</code> di Windows.
                    </p>
                    {releaseInfo && isSafeHttpsUrl(releaseInfo.releases_page_url) ? (
                      <a
                        href={releaseInfo.releases_page_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] items-center font-semibold text-[#22D3EE] hover:underline"
                      >
                        Buka Halaman GitHub Releases
                      </a>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Linux & macOS honest status */}
              <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-4">
                <h3 className="text-base font-bold text-[#F8FAFC]">Linux & macOS</h3>
                <p className="mt-2 text-xs leading-relaxed text-[#CBD5E1]">
                  Arsitektur kolektor Linux dan macOS sudah tersedia dalam kode sumber Python,
                  sedangkan paket biner terkompilasi belum dipublikasikan.
                </p>
                <div className="mt-3 rounded-md border border-[#263859] bg-[#111C33] p-3 font-mono-tabular text-xs text-[#E2E8F0]">
                  python3 -m agent.main
                </div>
              </div>
            </div>

            {/* Step-by-step installation & running guide */}
            <div className="grid gap-4 border-t border-[#263859] pt-5 md:grid-cols-2">
              <div>
                <h3 className="text-sm font-bold text-[#F8FAFC]">
                  Persyaratan Sistem & Cara Instalasi
                </h3>
                <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-[#CBD5E1]">
                  <li>• Sistem Operasi: Windows 10 atau Windows 11 (64-bit).</li>
                  <li>
                    • Jalankan{' '}
                    <code className="font-mono-tabular">FixIt-Diagnostic-Agent-Setup.exe</code> atau
                    versi portabel{' '}
                    <code className="font-mono-tabular">FixIt-Diagnostic-Agent.exe</code>.
                  </li>
                  <li>
                    • Aplikasi berjalan dalam mode baca-saja tanpa mengubah pengaturan sistem.
                  </li>
                </ul>
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#F8FAFC]">Cara Menghubungkan ke FixIt</h3>
                <ol className="mt-2 space-y-1.5 text-xs leading-relaxed text-[#CBD5E1]">
                  <li>
                    1. Buka aplikasi Agent hingga muncul Kode Pairing 6 karakter pada layar konsol.
                  </li>
                  <li>
                    2. Klik tombol Periksa Status Agent, masukkan Kode Pairing, dan centang
                    persetujuan.
                  </li>
                  <li>3. Pantau grafik hardware real-time lalu klik Mulai Pemindaian Diagnosis.</li>
                </ol>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
