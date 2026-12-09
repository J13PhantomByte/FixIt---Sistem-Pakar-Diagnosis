import type {Category} from '../types/fixit';
import {ForwardChainingDiagram} from '../components/ForwardChainingDiagram';

interface LandingPageProps {
  categories: Category[];
  categoriesLoading: boolean;
  categoriesError: string | null;
  onRetryCategories: () => void;
  onStartDiagnosis: (categoryId?: string | null) => void;
  onOpenAgent: () => void;
  onOpenTools: () => void;
}

const WORKFLOW_STEPS = [
  {
    number: '01',
    title: 'Pilih Kategori Masalah',
    detail:
      'Tentukan area gangguan seperti performa lambat, suhu panas, booting, jaringan Wi-Fi, tampilan, atau aplikasi.',
  },
  {
    number: '02',
    title: 'Tandai Gejala atau Hubungkan Agent',
    detail:
      'Centang gejala secara manual atau jalankan FixIt Diagnostic Agent untuk membaca telemetri CPU, RAM, disk, dan suhu.',
  },
  {
    number: '03',
    title: 'Evaluasi Aturan Forward Chaining',
    detail:
      'Mesin pakar Python mencocokkan fakta gejala dengan basis pengetahuan aturan IF-THEN secara deterministik.',
  },
  {
    number: '04',
    title: 'Penyebab & Solusi Bertahap',
    detail:
      'Lihat alasan kecocokan tiap aturan, tingkat pemenuhan syarat, serta urutan langkah perbaikan yang aman.',
  },
];

export function LandingPage({
  categories,
  categoriesLoading,
  categoriesError,
  onRetryCategories,
  onStartDiagnosis,
  onOpenAgent,
  onOpenTools,
}: LandingPageProps) {
  return (
    <div className="space-y-16 sm:space-y-20">
      {/* Hero Section: Two-column split */}
      <section className="grid items-stretch gap-8 pt-4 lg:grid-cols-12 lg:gap-10 lg:pt-8">
        <div className="flex flex-col justify-center lg:col-span-6">
          <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
            Sistem Pakar Berbasis Aturan · Forward Chaining
          </p>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-[#F8FAFC] sm:text-4xl lg:text-[2.75rem] lg:leading-[1.15]">
            Diagnosis Masalah Komputer Secara Terstruktur dan Transparan
          </h1>
          <p className="mt-4 max-w-xl text-base leading-relaxed text-[#CBD5E1]">
            FixIt membantu Anda melacak penyebab gangguan laptop maupun PC berdasarkan gejala nyata
            atau pembacaan perangkat keras langsung melalui FixIt Diagnostic Agent. Seluruh
            kesimpulan diturunkan oleh mesin aturan IF-THEN di backend Python.
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => onStartDiagnosis(null)}
              className="inline-flex min-h-[48px] items-center justify-center rounded-lg bg-[#06B6D4] px-6 py-3 text-sm font-semibold text-[#04121E] whitespace-nowrap shrink-0 transition-colors hover:bg-[#22D3EE] active:bg-[#0891B2]"
            >
              Mulai Diagnosis Sekarang
            </button>
            <button
              type="button"
              onClick={onOpenAgent}
              className="inline-flex min-h-[48px] items-center justify-center rounded-lg border border-[#22D3EE]/50 bg-[#0D212F] px-5 py-3 text-sm font-semibold text-[#22D3EE] whitespace-nowrap shrink-0 transition-colors hover:bg-[#182642]"
            >
              Monitor & Agent PC
            </button>
            <button
              type="button"
              onClick={onOpenTools}
              className="inline-flex min-h-[48px] items-center justify-center rounded-lg border border-[#263859] bg-[#111C33] px-5 py-3 text-sm font-medium text-[#E2E8F0] whitespace-nowrap shrink-0 transition-colors hover:border-[#22D3EE] hover:text-[#F8FAFC]"
            >
              Alat Bantu OS
            </button>
          </div>
        </div>

        <div className="lg:col-span-6">
          <ForwardChainingDiagram onStartDiagnosis={() => onStartDiagnosis(null)} />
        </div>
      </section>

      {/* Workflow Section: 4-stage sequential process */}
      <section aria-labelledby="workflow-heading" className="border-t border-[#263859] pt-12">
        <div className="max-w-2xl">
          <h2 id="workflow-heading" className="text-2xl font-bold text-[#F8FAFC]">
            Alur Kerja Diagnosis FixIt
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
            Setiap tahapan dirancang agar pengguna pemula dapat menemukan akar masalah tanpa harus
            menebak-nebak istilah teknis.
          </p>
        </div>

        <ol className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {WORKFLOW_STEPS.map((step) => (
            <li
              key={step.number}
              className="flex flex-col justify-between rounded-xl border border-[#263859] bg-[#111C33] p-5"
            >
              <div>
                <span className="font-mono-tabular text-sm font-semibold text-[#22D3EE]">
                  Langkah {step.number}
                </span>
                <h3 className="mt-2 text-base font-bold text-[#F8FAFC]">{step.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">{step.detail}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* Supported Problem Categories */}
      <section aria-labelledby="categories-heading" className="border-t border-[#263859] pt-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-2xl">
            <h2 id="categories-heading" className="text-2xl font-bold text-[#F8FAFC]">
              Kategori Masalah yang Didukung
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
              Pilih salah satu kategori di bawah ini untuk langsung memeriksa daftar gejala yang
              relevan pada komputer Anda.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onStartDiagnosis(null)}
            className="inline-flex min-h-[44px] items-center text-sm font-semibold text-[#22D3EE] hover:text-[#67E8F9] whitespace-nowrap shrink-0"
          >
            Lihat semua gejala
          </button>
        </div>

        {categoriesLoading ? (
          <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true">
            {Array.from({length: 6}).map((_, idx) => (
              <div
                key={`cat-skel-${idx}`}
                className="h-36 animate-pulse rounded-xl border border-[#263859] bg-[#111C33]"
              />
            ))}
          </div>
        ) : categoriesError ? (
          <div
            role="alert"
            className="mt-8 rounded-xl border border-[#FB7185]/40 bg-[#111C33] p-6"
          >
            <p className="text-sm font-semibold text-[#FB7185]">
              Gagal memuat daftar kategori dari backend
            </p>
            <p className="mt-1 text-sm text-[#CBD5E1]">{categoriesError}</p>
            <button
              type="button"
              onClick={onRetryCategories}
              className="mt-4 inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-sm font-medium text-[#F8FAFC] hover:border-[#22D3EE]"
            >
              Coba Muat Ulang
            </button>
          </div>
        ) : categories.length === 0 ? (
          <div className="mt-8 rounded-xl border border-[#263859] bg-[#111C33] p-6 text-sm text-[#94A3B8]">
            Belum ada kategori masalah yang terdaftar di basis pengetahuan.
          </div>
        ) : (
          <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {categories.map((category, idx) => (
              <button
                key={category.id}
                type="button"
                onClick={() => onStartDiagnosis(category.id)}
                className="group flex min-h-[136px] flex-col justify-between rounded-xl border border-[#263859] bg-[#111C33] p-5 text-left transition-colors hover:border-[#22D3EE] hover:bg-[#182642]"
              >
                <div>
                  <span className="font-mono-tabular text-xs text-[#94A3B8]">
                    0{idx + 1} · {category.id}
                  </span>
                  <h3 className="mt-1.5 text-base font-bold text-[#F8FAFC] group-hover:text-[#22D3EE]">
                    {category.name}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-[#CBD5E1]">
                    {category.description}
                  </p>
                </div>
                <span className="mt-4 text-xs font-semibold text-[#14B8A6] group-hover:text-[#22D3EE]">
                  Periksa gejala kategori ini
                </span>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
