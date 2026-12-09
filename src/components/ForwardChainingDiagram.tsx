import {useState} from 'react';

interface SchematicCase {
  id: string;
  label: string;
  ruleId: string;
  conditions: string[];
  conclusion: string;
  actionHint: string;
}

const SAMPLE_CASES: SchematicCase[] = [
  {
    id: 'ram',
    label: 'Laptop Lambat',
    ruleId: 'R01',
    conditions: [
      'G01: Respon aplikasi lambat',
      'G02: Penggunaan RAM di atas 85%',
      'G03: Banyak aplikasi startup aktif',
    ],
    conclusion: 'Penggunaan Memori (RAM) Berlebihan',
    actionHint: 'Tutup proses berat dan nonaktifkan aplikasi startup.',
  },
  {
    id: 'heat',
    label: 'Overheating',
    ruleId: 'R02',
    conditions: [
      'G06: Bodi terasa sangat panas',
      'G07: Kipas berputar kencang terus',
      'G08: Mati mendadak saat beban berat',
    ],
    conclusion: 'Overheating dan Pendinginan Terhambat',
    actionHint: 'Bersihkan ventilasi debu dan pantau suhu prosesor.',
  },
  {
    id: 'wifi',
    label: 'Wi-Fi Hilang',
    ruleId: 'R04',
    conditions: [
      'G14: Menu Wi-Fi tidak terdeteksi',
      'G15: Adapter bertanda seru kuning',
      'G16: Perangkat lain bisa terhubung',
    ],
    conclusion: 'Gangguan Driver atau Adapter Wi-Fi',
    actionHint: 'Aktifkan ulang adapter atau pasang driver resmi.',
  },
];

interface ForwardChainingDiagramProps {
  onStartDiagnosis: () => void;
}

export function ForwardChainingDiagram({onStartDiagnosis}: ForwardChainingDiagramProps) {
  const [activeId, setActiveId] = useState<string>('ram');
  const activeCase = SAMPLE_CASES.find((c) => c.id === activeId) ?? SAMPLE_CASES[0];

  return (
    <section
      aria-label="Simulasi alur aturan Forward Chaining"
      className="rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#263859] pb-4">
        <div>
          <p className="font-mono-tabular text-xs font-medium text-[#22D3EE]">
            Model Inferensi · Forward Chaining
          </p>
          <h2 className="mt-1 text-base font-semibold text-[#F8FAFC]">
            Contoh Evaluasi Aturan IF-THEN
          </h2>
        </div>

        <div
          role="group"
          aria-label="Pilih contoh kasus aturan"
          className="flex flex-wrap items-center gap-1 rounded-lg border border-[#263859] bg-[#0A1120] p-1"
        >
          {SAMPLE_CASES.map((item) => {
            const selected = item.id === activeCase.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveId(item.id)}
                aria-pressed={selected}
                className={`min-h-[44px] sm:min-h-[34px] rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  selected
                    ? 'bg-[#182642] text-[#22D3EE]'
                    : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-5 space-y-4">
        {/* Step 1: IF conditions */}
        <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono-tabular text-xs font-semibold text-[#14B8A6]">
              IF (Fakta Gejala Terpilih)
            </span>
            <span className="font-mono-tabular text-xs text-[#94A3B8]">
              {activeCase.conditions.length} kondisi
            </span>
          </div>
          <ul className="mt-3 space-y-2">
            {activeCase.conditions.map((cond) => (
              <li
                key={cond}
                className="flex items-start gap-2.5 text-sm text-[#E2E8F0]"
              >
                <span
                  aria-hidden="true"
                  className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-sm bg-[#22D3EE]"
                />
                <span>{cond}</span>
              </li>
            ))}
          </ul>
        </div>

        {/* Connector arrow */}
        <div className="flex items-center justify-center gap-3 text-xs text-[#94A3B8]">
          <span className="h-px flex-1 bg-[#263859]" aria-hidden="true" />
          <span className="font-mono-tabular text-[#22D3EE]">
            Evaluasi Aturan {activeCase.ruleId}
          </span>
          <span className="h-px flex-1 bg-[#263859]" aria-hidden="true" />
        </div>

        {/* Step 2: THEN conclusion */}
        <div className="rounded-lg border border-[#14B8A6]/40 bg-[#0D212F] p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono-tabular text-xs font-semibold text-[#34D399]">
              THEN (Kesimpulan Sistem Pakar)
            </span>
            <span className="font-mono-tabular text-xs text-[#E2E8F0]">
              Kecocokan 100.0%
            </span>
          </div>
          <p className="mt-2 text-base font-semibold text-[#F8FAFC]">
            {activeCase.conclusion}
          </p>
          <p className="mt-1 text-sm text-[#CBD5E1]">{activeCase.actionHint}</p>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#263859] pt-4 text-xs text-[#94A3B8]">
        <span>Seluruh inferensi diproses di backend Python tanpa model generatif.</span>
        <button
          type="button"
          onClick={onStartDiagnosis}
          className="inline-flex min-h-[44px] items-center font-semibold text-[#22D3EE] hover:text-[#67E8F9] whitespace-nowrap shrink-0"
        >
          Uji dengan gejala Anda
        </button>
      </div>
    </section>
  );
}
