import {useState} from 'react';
import type {DiagnosisResponse, RiskLevel} from '../types/fixit';

interface DiagnosisResultViewProps {
  result: DiagnosisResponse;
  onResetDiagnosis: () => void;
  onOpenTools: () => void;
}

function getSeverityLabel(severity: string): string {
  if (severity === 'tinggi') return 'Prioritas Tinggi';
  if (severity === 'sedang') return 'Prioritas Sedang';
  return 'Prioritas Ringan';
}

function getRiskLevelMeta(risk: RiskLevel | null | undefined): {
  label: string;
  badgeClass: string;
} {
  switch (risk) {
    case 'kritis':
      return {
        label: 'Risiko Kritis',
        badgeClass: 'border-[#FB7185]/60 bg-[#25131B] text-[#FB7185]',
      };
    case 'tinggi':
      return {
        label: 'Risiko Tinggi',
        badgeClass: 'border-[#FB923C]/60 bg-[#24160F] text-[#FB923C]',
      };
    case 'sedang':
      return {
        label: 'Risiko Sedang',
        badgeClass: 'border-[#FBBF24]/50 bg-[#1F1A12] text-[#FBBF24]',
      };
    case 'rendah':
      return {
        label: 'Risiko Rendah',
        badgeClass: 'border-[#34D399]/50 bg-[#0E241E] text-[#34D399]',
      };
    default:
      return {
        label: 'Risiko Belum Terukur',
        badgeClass: 'border-[#94A3B8]/40 bg-[#151E30] text-[#94A3B8]',
      };
  }
}

export function DiagnosisResultView({
  result,
  onResetDiagnosis,
  onOpenTools,
}: DiagnosisResultViewProps) {
  const [showTrace, setShowTrace] = useState(false);

  return (
    <section aria-label="Hasil diagnosis sistem pakar" className="space-y-8">
      {/* Header status summary */}
      <div className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
              <span>
                Status:{' '}
                <strong className="text-[#22D3EE]">
                  {result.status === 'full_match'
                    ? 'Aturan Terpenuhi Penuh'
                    : result.status === 'partial_match'
                      ? 'Aturan Terpenuhi Sebagian'
                      : 'Tidak Ada Aturan Cocok'}
                </strong>
              </span>
              {result.diagnosis_id ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>ID: {result.diagnosis_id.slice(0, 8)}</span>
                </>
              ) : null}
              {result.timestamp || result.created_at ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {new Intl.DateTimeFormat('id-ID', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    }).format(new Date(result.timestamp || result.created_at || ''))}
                  </span>
                </>
              ) : null}
              {result.history_id ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Tersimpan ke Riwayat</span>
                </>
              ) : null}
              {result.engine_source ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    Engine:{' '}
                    {result.engine_source === 'edge_function'
                      ? 'Forward Chaining (Cloud Edge)'
                      : result.engine_source === 'local_agent'
                        ? 'Forward Chaining (Agent Lokal)'
                        : 'Forward Chaining (Web)'}
                  </span>
                </>
              ) : null}
              {result.risk_level ? (
                <span
                  className={`rounded border px-2 py-0.5 text-xs font-semibold ${getRiskLevelMeta(result.risk_level).badgeClass}`}
                >
                  {getRiskLevelMeta(result.risk_level).label}
                </span>
              ) : null}
            </div>
            <h2 className="mt-2 text-2xl font-bold text-[#F8FAFC]">Hasil Analisis Sistem Pakar</h2>
            <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">{result.summary_message}</p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onResetDiagnosis}
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-sm font-semibold text-[#04121E] whitespace-nowrap shrink-0 transition-colors hover:bg-[#22D3EE]"
            >
              Diagnosis Ulang
            </button>
            <button
              type="button"
              onClick={onOpenTools}
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-sm font-medium text-[#F1F5F9] whitespace-nowrap shrink-0 transition-colors hover:border-[#22D3EE]"
            >
              Cek Alat Bantu OS
            </button>
          </div>
        </div>

        {/* Evidence from hardware telemetry when applicable */}
        {result.evidence && result.evidence.length > 0 ? (
          <div className="mt-6 border-t border-[#263859] pt-5">
            <h3 className="text-sm font-semibold text-[#F1F5F9]">
              Bukti Telemetri Perangkat Keras ({result.evidence.length})
            </h3>
            <div className="mt-3 overflow-x-auto rounded-lg border border-[#263859] bg-[#0A1120]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#263859] text-[#94A3B8]">
                    <th className="px-3.5 py-2.5 font-medium">Fakta</th>
                    <th className="px-3.5 py-2.5 font-medium">Komponen</th>
                    <th className="px-3.5 py-2.5 font-medium">Nilai Terukur</th>
                    <th className="px-3.5 py-2.5 font-medium">Ambang Batas</th>
                    <th className="px-3.5 py-2.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#263859] text-[#E2E8F0]">
                  {result.evidence.map((item, idx) => (
                    <tr key={`${item.fact_id}-${idx}`}>
                      <td className="px-3.5 py-2.5 font-mono-tabular font-semibold text-[#14B8A6]">
                        {item.fact_id}
                      </td>
                      <td className="px-3.5 py-2.5">{item.component}</td>
                      <td className="px-3.5 py-2.5 font-mono-tabular">{item.observed}</td>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-[#94A3B8]">
                        {item.threshold}
                      </td>
                      <td
                        className={`px-3.5 py-2.5 font-mono-tabular font-semibold ${
                          item.status === 'critical' ? 'text-[#FB7185]' : 'text-[#FBBF24]'
                        }`}
                      >
                        {item.status === 'critical' ? 'Kritis' : 'Peringatan'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        {/* Selected symptoms / facts summary */}
        <div className="mt-6 border-t border-[#263859] pt-5">
          <h3 className="text-sm font-semibold text-[#F1F5F9]">
            Ringkasan Gejala & Fakta Teridentifikasi ({result.selected_symptoms.length})
          </h3>
          {result.selected_symptoms.length > 0 ? (
            <ul className="mt-3 grid gap-2 sm:grid-cols-2">
              {result.selected_symptoms.map((symptom) => (
                <li
                  key={symptom.id}
                  className="flex items-start gap-2.5 rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2.5 text-sm text-[#E2E8F0]"
                >
                  <span className="font-mono-tabular shrink-0 text-xs font-semibold text-[#14B8A6]">
                    {symptom.id}
                  </span>
                  <span>{symptom.label}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-[#94A3B8]">
              Tidak ada fakta gejala kritis atau peringatan yang terpicu dari pembacaan sensor.
            </p>
          )}

          {result.unsupported_sensors && result.unsupported_sensors.length > 0 ? (
            <p className="mt-3 text-xs text-[#94A3B8]">
              Sensor tidak tersedia / tidak didukung pada perangkat ini:{' '}
              {result.unsupported_sensors.join(', ')}.
            </p>
          ) : null}

          {result.unknown_symptoms.length > 0 ? (
            <p className="mt-3 text-xs text-[#FBBF24]">
              Catatan: Kode gejala tidak dikenal diabaikan oleh mesin (
              {result.unknown_symptoms.join(', ')}).
            </p>
          ) : null}
        </div>
      </div>

      {/* Prioritized recommendations summary when provided by Cloud Edge Engine */}
      {result.recommendations && result.recommendations.length > 0 ? (
        <div className="rounded-xl border border-[#22D3EE]/40 bg-[#111C33] p-5 sm:p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-base font-bold text-[#F8FAFC]">
              Ringkasan Rekomendasi Prioritas ({result.recommendations.length})
            </h3>
            <span className="font-mono-tabular text-xs text-[#22D3EE]">
              {result.engine_version ? `Engine ${result.engine_version}` : 'Forward Chaining'}
            </span>
          </div>
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            {result.recommendations.map((rec) => (
              <div
                key={rec.rule_id}
                className="rounded-lg border border-[#263859] bg-[#0A1120] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono-tabular font-semibold text-[#14B8A6]">
                    {rec.rule_id}
                  </span>
                  <span className="font-mono-tabular text-[#94A3B8]">
                    {getSeverityLabel(rec.priority)}
                  </span>
                </div>
                <h4 className="mt-1.5 text-sm font-bold text-[#F8FAFC]">{rec.title}</h4>
                <ol className="mt-2 space-y-1 text-xs leading-relaxed text-[#CBD5E1]">
                  {rec.steps.map((step, stepIdx) => (
                    <li key={`${rec.rule_id}-rec-${stepIdx}`}>
                      {stepIdx + 1}. {step}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Matched rules list OR No match guidance */}
      {result.matched_rules.length > 0 ? (
        <div className="space-y-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-lg font-bold text-[#F8FAFC]">
              Kemungkinan Penyebab & Solusi Bertahap
            </h3>
            <span className="font-mono-tabular text-xs text-[#94A3B8]">
              {result.matched_rules.length} aturan teridentifikasi
            </span>
          </div>

          {result.matched_rules.map((rule) => {
            const isFull = rule.match_type === 'full';
            return (
              <article
                key={rule.rule_id}
                className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
              >
                {/* Metadata row - unboxed typography */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#263859] pb-4">
                  <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs text-[#94A3B8]">
                    <span className="font-semibold text-[#22D3EE]">Aturan {rule.rule_id}</span>
                    <span aria-hidden="true">·</span>
                    <span>{rule.category_name}</span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        isFull ? 'font-semibold text-[#34D399]' : 'font-semibold text-[#FBBF24]'
                      }
                    >
                      {rule.match_label}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{getSeverityLabel(rule.severity)}</span>
                  </div>

                  <div className="text-right">
                    <span className="font-mono-tabular text-lg font-bold text-[#F8FAFC]">
                      {rule.match_percentage.toFixed(1)}%
                    </span>
                    <span className="ml-2 font-mono-tabular text-xs text-[#94A3B8]">
                      ({rule.matched_count}/{rule.total_conditions} syarat)
                    </span>
                  </div>
                </div>

                {/* Progress bar showing proportion of rule conditions met */}
                <div className="mt-4">
                  <div
                    className="h-2 w-full overflow-hidden rounded-sm bg-[#0A1120]"
                    role="progressbar"
                    aria-valuenow={Math.round(rule.match_percentage)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={`Tingkat kecocokan aturan ${rule.rule_id}: ${rule.match_percentage}%`}
                  >
                    <div
                      className={`h-full transition-all ${
                        isFull ? 'bg-[#14B8A6]' : 'bg-[#FBBF24]'
                      }`}
                      style={{width: `${Math.min(100, Math.max(0, rule.match_percentage))}%`}}
                    />
                  </div>
                </div>

                <h4 className="mt-4 text-xl font-bold text-[#F8FAFC]">{rule.title}</h4>
                <p className="mt-2 text-sm font-medium text-[#E2E8F0]">{rule.conclusion}</p>

                {/* Reasoning & condition breakdown */}
                <div className="mt-5 grid gap-4 lg:grid-cols-2">
                  <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-4">
                    <h5 className="text-xs font-semibold text-[#22D3EE]">Alasan Hasil Diagnosis</h5>
                    <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">{rule.reason}</p>
                  </div>

                  <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-4">
                    <h5 className="text-xs font-semibold text-[#14B8A6]">
                      Gejala yang Mendukung Aturan Ini
                    </h5>
                    <ul className="mt-2 space-y-1.5 text-sm text-[#E2E8F0]">
                      {rule.matched_symptoms.map((sym) => (
                        <li key={sym.id} className="flex items-start gap-2">
                          <span className="font-mono-tabular shrink-0 text-xs font-semibold text-[#34D399]">
                            [Cocok]
                          </span>
                          <span>
                            {sym.id}: {sym.label}
                          </span>
                        </li>
                      ))}
                      {rule.missing_symptoms.map((sym) => (
                        <li key={sym.id} className="flex items-start gap-2 text-[#94A3B8]">
                          <span className="font-mono-tabular shrink-0 text-xs">
                            [Belum dipilih]
                          </span>
                          <span>
                            {sym.id}: {sym.label}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>

                {/* Step-by-step recommendations */}
                <div className="mt-6 border-t border-[#263859] pt-5">
                  <h5 className="text-sm font-semibold text-[#F8FAFC]">
                    Rekomendasi Langkah Penyelesaian Bertahap
                  </h5>
                  <ol className="mt-3 space-y-2.5">
                    {rule.solutions.map((step, index) => (
                      <li
                        key={`${rule.rule_id}-sol-${index}`}
                        className="flex items-start gap-3 text-sm leading-relaxed text-[#E2E8F0]"
                      >
                        <span className="font-mono-tabular inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[#263859] bg-[#0A1120] text-xs font-semibold text-[#22D3EE]">
                          {index + 1}
                        </span>
                        <span className="pt-0.5">{step}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-[#FBBF24]/40 bg-[#111C33] p-6">
          <h3 className="text-lg font-bold text-[#F8FAFC]">
            Belum Ada Aturan yang Memenuhi Ambang Batas Kecocokan
          </h3>
          <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">
            Mesin sistem pakar tidak memaksakan kesimpulan apabila gejala yang dipilih belum
            mencapai minimal 50% kondisi pada salah satu aturan basis pengetahuan. Silakan pilih
            gejala tambahan yang paling menggambarkan kondisi perangkat Anda, atau periksa panduan
            Alat Bantu Diagnosis untuk pemeriksaan perangkat keras langsung.
          </p>
        </div>
      )}

      {/* Formula explanation & Forward Chaining trace */}
      <div className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6">
        <h3 className="text-sm font-semibold text-[#F8FAFC]">
          Transparansi Perhitungan Kecocokan & Jejak Forward Chaining
        </h3>
        <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">{result.formula_explanation}</p>

        <div className="mt-4">
          <button
            type="button"
            onClick={() => setShowTrace((prev) => !prev)}
            aria-expanded={showTrace}
            className="inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#22D3EE] transition-colors hover:border-[#22D3EE]"
          >
            {showTrace ? 'Sembunyikan Jejak Inferensi' : 'Lihat Jejak Inferensi Forward Chaining'}
          </button>

          {showTrace ? (
            <ol className="mt-4 space-y-2 rounded-lg border border-[#263859] bg-[#0A1120] p-4 font-mono-tabular text-xs leading-relaxed text-[#CBD5E1]">
              {result.inference_trace.map((line, idx) => (
                <li key={`trace-${idx}`} className="flex items-start gap-2.5">
                  <span className="shrink-0 text-[#14B8A6]">{idx + 1}.</span>
                  <span>{line}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      </div>
    </section>
  );
}
