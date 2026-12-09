import {useEffect, useState} from 'react';
import {useOsDetection} from '../hooks/useOsDetection';
import {ApiError, fetchDiagnosticTools, isSafeHttpsUrl} from '../services/api';
import type {DiagnosticTool, OsFamily} from '../types/fixit';

const OS_OPTIONS: {id: OsFamily; label: string}[] = [
  {id: 'windows', label: 'Windows'},
  {id: 'macos', label: 'macOS'},
  {id: 'linux', label: 'Linux'},
];

export function ToolsPage() {
  const detectedOs = useOsDetection();
  const [selectedOs, setSelectedOs] = useState<OsFamily>(detectedOs ?? 'windows');
  const [tools, setTools] = useState<DiagnosticTool[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const loadTools = async (osFamily: OsFamily) => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchDiagnosticTools(osFamily);
      setTools(data);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Gagal mengambil daftar alat bantu diagnosis dari backend.',
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTools(selectedOs);
  }, [selectedOs]);

  const osLabel = OS_OPTIONS.find((item) => item.id === selectedOs)?.label ?? selectedOs;

  return (
    <div className="space-y-8">
      <div className="border-b border-[#263859] pb-6">
        <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
          Utilitas Pemeriksaan Perangkat · Sumber Resmi
        </p>
        <h1 className="mt-2 text-2xl font-bold text-[#F8FAFC] sm:text-3xl">
          Alat Bantu Diagnosis Berdasarkan Sistem Operasi
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[#CBD5E1]">
          Gunakan utilitas bawaan atau alat resmi berikut untuk memeriksa kesehatan RAM, SSD/HDD,
          dan suhu prosesor secara langsung. FixIt tidak pernah mengunduh atau menjalankan script
          apa pun secara otomatis di perangkat Anda.
        </p>
      </div>

      {/* OS Detection + Manual Selector */}
      <section
        aria-label="Pemilihan sistem operasi"
        className="flex flex-col justify-between gap-4 rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:flex-row sm:items-center"
      >
        <div>
          <p className="text-sm font-semibold text-[#F8FAFC]">
            {detectedOs
              ? `Sistem operasi terdeteksi otomatis: ${OS_OPTIONS.find((o) => o.id === detectedOs)?.label}`
              : 'Sistem operasi tidak dapat dideteksi otomatis oleh browser'}
          </p>
          <p className="mt-1 text-xs text-[#94A3B8]">
            Anda dapat mengganti pilihan sistem operasi secara manual di samping untuk melihat alat
            yang sesuai.
          </p>
        </div>

        <div
          role="group"
          aria-label="Pilih sistem operasi"
          className="flex flex-wrap items-center gap-1 rounded-lg border border-[#263859] bg-[#0A1120] p-1 shrink-0"
        >
          {OS_OPTIONS.map((osItem) => {
            const active = selectedOs === osItem.id;
            return (
              <button
                key={osItem.id}
                type="button"
                onClick={() => setSelectedOs(osItem.id)}
                aria-pressed={active}
                className={`min-h-[44px] sm:min-h-[38px] rounded-md px-4 py-1.5 text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-[#06B6D4] text-[#04121E] font-semibold'
                    : 'text-[#CBD5E1] hover:text-[#F8FAFC]'
                }`}
              >
                {osItem.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* Tools List */}
      <section aria-label={`Daftar alat bantu diagnosis untuk ${osLabel}`}>
        {loading ? (
          <div className="grid gap-4 md:grid-cols-2" aria-busy="true">
            {Array.from({length: 4}).map((_, idx) => (
              <div
                key={`tool-skel-${idx}`}
                className="h-44 animate-pulse rounded-xl border border-[#263859] bg-[#111C33]"
              />
            ))}
          </div>
        ) : error ? (
          <div role="alert" className="rounded-xl border border-[#FB7185]/40 bg-[#111C33] p-6">
            <p className="text-sm font-semibold text-[#FB7185]">
              Gagal memuat alat bantu diagnosis
            </p>
            <p className="mt-1 text-sm text-[#CBD5E1]">{error}</p>
            <button
              type="button"
              onClick={() => void loadTools(selectedOs)}
              className="mt-4 inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-sm font-medium text-[#F8FAFC] hover:border-[#22D3EE]"
            >
              Coba Lagi
            </button>
          </div>
        ) : tools.length === 0 ? (
          <div className="rounded-xl border border-[#263859] bg-[#111C33] p-6 text-sm text-[#94A3B8]">
            Belum ada alat bantu diagnosis yang terdaftar untuk sistem operasi {osLabel}.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {tools.map((tool) => {
              const safeUrl = isSafeHttpsUrl(tool.official_url);
              return (
                <article
                  key={tool.id}
                  className="flex flex-col justify-between rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
                      <span className="font-semibold text-[#14B8A6]">{osLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>{tool.tool_type}</span>
                    </div>
                    <h2 className="mt-2 text-lg font-bold text-[#F8FAFC]">{tool.name}</h2>
                    <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">{tool.purpose}</p>
                    <div className="mt-4 rounded-lg border border-[#263859] bg-[#0A1120] p-3.5">
                      <p className="text-xs font-semibold text-[#22D3EE]">Kapan Digunakan</p>
                      <p className="mt-1 text-xs leading-relaxed text-[#CBD5E1]">
                        {tool.when_to_use}
                      </p>
                    </div>
                  </div>

                  <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#263859] pt-4">
                    <span className="text-xs text-[#94A3B8]">{tool.official_source_label}</span>
                    {safeUrl ? (
                      <a
                        href={tool.official_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#22D3EE]/60 bg-[#0D212F] px-4 py-2 text-xs font-semibold text-[#22D3EE] whitespace-nowrap shrink-0 transition-colors hover:bg-[#182642]"
                      >
                        Buka Sumber Resmi
                      </a>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
