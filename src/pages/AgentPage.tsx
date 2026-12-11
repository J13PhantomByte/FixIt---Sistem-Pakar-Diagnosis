import {useCallback, useEffect, useState} from 'react';
import {CloudSyncSection} from '../components/CloudSyncSection';
import {useOsDetection} from '../hooks/useOsDetection';
import {ApiError, fetchAgentReleases, isSafeHttpsUrl} from '../services/api';
import type {AgentReleaseInfo, CloudUser, GuestSessionInfo} from '../types/fixit';

interface AgentPageProps {
  onOpenTools: () => void;
  onOpenManualDiagnosis?: () => void;
  cloudUser?: CloudUser | null;
  cloudAccessToken?: string | null;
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
  onCloudAuthenticated?: (user: CloudUser, accessToken: string) => void;
  onCloudLoggedOut?: () => void;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || bytes < 0) return 'Ukuran tidak tersedia';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AgentPage({
  onOpenTools,
  onOpenManualDiagnosis,
  cloudUser = null,
  cloudAccessToken = null,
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
  onCloudAuthenticated,
  onCloudLoggedOut,
}: AgentPageProps) {
  const detectedOs = useOsDetection();

  const [releaseInfo, setReleaseInfo] = useState<AgentReleaseInfo | null>(null);
  const [releaseLoading, setReleaseLoading] = useState<boolean>(true);
  const [releaseError, setReleaseError] = useState<string | null>(null);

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

  useEffect(() => {
    void loadReleases(false);
  }, [loadReleases]);

  return (
    <div className="space-y-10">
      {/* Header */}
      <div className="border-b border-[#263859] pb-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
              FixIt Diagnostic Agent · Zero-Config Automatic Diagnosis & Cloud Sync
            </p>
            <h1 className="mt-2 text-2xl font-bold text-[#F8FAFC] sm:text-3xl">
              Hub Cloud & Agent Diagnostik Komputer
            </h1>
            <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[#CBD5E1]">
              Cukup unduh dan buka{' '}
              <code className="font-mono-tabular text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
              tanpa konfigurasi URL atau kode pairing. Agent otomatis mengenali komputer Anda,
              menjalankan mesin <strong className="text-[#E2E8F0]">Forward Chaining</strong> lokal,
              menyinkronkan hasil melalui <strong className="text-[#22D3EE]">HTTPS</strong>, dan
              membuka halaman ini secara langsung.
            </p>
          </div>
          {onOpenManualDiagnosis ? (
            <button
              type="button"
              onClick={onOpenManualDiagnosis}
              className="inline-flex min-h-[42px] shrink-0 items-center rounded-lg border border-[#263859] bg-[#111C33] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
            >
              Atau Diagnosis Gejala Manual
            </button>
          ) : null}
        </div>
      </div>

      {/* Primary Cloud Dashboard (Guest Mode or Authenticated Account Mode) */}
      {onCloudAuthenticated && onCloudLoggedOut ? (
        <CloudSyncSection
          cloudUser={cloudUser}
          cloudAccessToken={cloudAccessToken}
          guestSession={guestSession}
          claimingDevice={claimingDevice}
          claimNotice={claimNotice}
          claimError={claimError}
          cloudRefreshNonce={cloudRefreshNonce}
          onClearClaimFeedback={onClearClaimFeedback}
          onClearGuestSession={onClearGuestSession}
          onGuestSessionActivated={onGuestSessionActivated}
          passwordRecoveryMode={passwordRecoveryMode}
          onClearPasswordRecovery={onClearPasswordRecovery}
          onAuthenticated={onCloudAuthenticated}
          onLoggedOut={onCloudLoggedOut}
          onOpenTools={onOpenTools}
        />
      ) : null}

      {/* Download & Installation Section (GitHub Releases) */}
      <section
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
              <strong className="text-[#E2E8F0]">v{releaseInfo?.version ?? '2.0.0'}</strong>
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
                    Zero-Config · Tanpa perlu instal Python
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
                      <code className="font-mono-tabular">v2.0.0</code>) atau jalankan{' '}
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

            {/* Step-by-step zero-config guide */}
            <div className="grid gap-4 border-t border-[#263859] pt-5 md:grid-cols-2">
              <div>
                <h3 className="text-sm font-bold text-[#F8FAFC]">
                  Persyaratan & Cara Kerja Terminal Agent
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
                    • Jendela terminal tetap terlihat dan menampilkan log aktivitas (pemindaian
                    hardware, Forward Chaining lokal, dan sinkronisasi cloud) secara transparan.
                  </li>
                  <li>
                    • Berjalan baca-saja tanpa membuka port lokal, tanpa server HTTP lokal, dan
                    tanpa memerlukan izin jaringan lokal browser.
                  </li>
                </ul>
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#F8FAFC]">
                  3 Langkah Diagnosis Otomatis (Zero-Config)
                </h3>
                <ol className="mt-2 space-y-1.5 text-xs leading-relaxed text-[#CBD5E1]">
                  <li>
                    1. Unduh dan klik dua kali{' '}
                    <code className="font-mono-tabular">FixIt-Diagnostic-Agent.exe</code>. Tidak
                    perlu masuk akun, URL, atau kode pairing.
                  </li>
                  <li>
                    2. Agent otomatis memindai CPU, RAM, disk, baterai, jaringan, dan suhu,
                    menjalankan Forward Chaining, lalu membuka halaman dashboard ini dengan sesi
                    perangkat terisolasi.
                  </li>
                  <li>
                    3. Biarkan terminal Agent berjalan agar Anda dapat memicu pemindaian ulang kapan
                    saja. Masuk atau daftar akun bersifat opsional bila Anda ingin menyimpan riwayat
                    lintas perangkat.
                  </li>
                </ol>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
