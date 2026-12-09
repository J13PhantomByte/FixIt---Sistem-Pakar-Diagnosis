import {useEffect, useMemo, useRef, useState} from 'react';
import {DiagnosisResultView} from '../components/DiagnosisResultView';
import {ApiError, fetchSymptoms, runDiagnosis} from '../services/api';
import type {Category, DiagnosisResponse, Symptom} from '../types/fixit';

const MAX_SYMPTOMS_LIMIT = 15;

interface DiagnosisPageProps {
  categories: Category[];
  selectedCategoryId: string | null;
  onSelectCategory: (categoryId: string | null) => void;
  onOpenTools: () => void;
}

export function DiagnosisPage({
  categories,
  selectedCategoryId,
  onSelectCategory,
  onOpenTools,
}: DiagnosisPageProps) {
  const [symptoms, setSymptoms] = useState<Symptom[]>([]);
  const [loadingSymptoms, setLoadingSymptoms] = useState<boolean>(true);
  const [symptomsError, setSymptomsError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [saveHistory, setSaveHistory] = useState<boolean>(true);

  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<DiagnosisResponse | null>(null);

  const resultSectionRef = useRef<HTMLDivElement | null>(null);

  const loadSymptoms = async (catId: string | null) => {
    setLoadingSymptoms(true);
    setSymptomsError(null);
    try {
      const data = await fetchSymptoms(catId);
      setSymptoms(data);
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : 'Gagal mengambil daftar gejala dari backend Python.';
      setSymptomsError(message);
    } finally {
      setLoadingSymptoms(false);
    }
  };

  useEffect(() => {
    void loadSymptoms(selectedCategoryId);
  }, [selectedCategoryId]);

  const filteredSymptoms = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return symptoms;
    return symptoms.filter(
      (s) =>
        s.label.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q),
    );
  }, [symptoms, searchQuery]);

  const toggleSymptom = (symptomId: string) => {
    setValidationError(null);
    setSubmitError(null);
    setSelectedIds((prev) => {
      if (prev.includes(symptomId)) {
        return prev.filter((id) => id !== symptomId);
      }
      if (prev.length >= MAX_SYMPTOMS_LIMIT) {
        setValidationError(
          `Maksimal ${MAX_SYMPTOMS_LIMIT} gejala dapat dipilih dalam satu kali diagnosis.`,
        );
        return prev;
      }
      return [...prev, symptomId];
    });
  };

  const handleClearSelection = () => {
    setSelectedIds([]);
    setValidationError(null);
    setSubmitError(null);
  };

  const handleResetDiagnosis = () => {
    setResult(null);
    setSelectedIds([]);
    setValidationError(null);
    setSubmitError(null);
    window.scrollTo({top: 0, behavior: 'smooth'});
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError(null);
    setSubmitError(null);

    if (selectedIds.length === 0) {
      setValidationError(
        'Pilih minimal satu gejala yang dialami komputer Anda sebelum menjalankan diagnosis.',
      );
      return;
    }

    if (selectedIds.length > MAX_SYMPTOMS_LIMIT) {
      setValidationError(
        `Jumlah gejala melebihi batas maksimum (${MAX_SYMPTOMS_LIMIT} gejala).`,
      );
      return;
    }

    setSubmitting(true);
    try {
      const response = await runDiagnosis({
        categoryId: selectedCategoryId,
        symptomIds: selectedIds,
        saveHistory,
      });
      setResult(response);
      window.setTimeout(() => {
        resultSectionRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'});
      }, 60);
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : 'Gagal memproses diagnosis. Pastikan backend Python aktif.';
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-10">
      <div className="border-b border-[#263859] pb-6">
        <p className="font-mono-tabular text-xs font-medium text-[#14B8A6]">
          Modul Input Gejala · Mesin Aturan Backend
        </p>
        <h1 className="mt-2 text-2xl font-bold text-[#F8FAFC] sm:text-3xl">
          Diagnosis Permasalahan Komputer
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[#CBD5E1]">
          Pilih kategori masalah untuk menyaring gejala, atau biarkan pada Semua Kategori apabila
          Anda mengalami gangguan dari beberapa bagian sekaligus.
        </p>
      </div>

      {/* Category Filter Bar */}
      <section aria-labelledby="category-filter-heading" className="space-y-3">
        <h2 id="category-filter-heading" className="text-sm font-semibold text-[#F1F5F9]">
          1. Pilih Kategori Masalah
        </h2>
        <div
          role="group"
          aria-label="Filter kategori gejala"
          className="flex flex-wrap gap-2"
        >
          <button
            type="button"
            onClick={() => onSelectCategory(null)}
            aria-pressed={selectedCategoryId === null}
            className={`min-h-[44px] rounded-lg border px-4 py-2 text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
              selectedCategoryId === null
                ? 'border-[#22D3EE] bg-[#182642] text-[#22D3EE]'
                : 'border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#3B527E] hover:text-[#F8FAFC]'
            }`}
          >
            Semua Kategori
          </button>
          {categories.map((cat) => {
            const active = selectedCategoryId === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => onSelectCategory(cat.id)}
                aria-pressed={active}
                className={`min-h-[44px] rounded-lg border px-4 py-2 text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'border-[#22D3EE] bg-[#182642] text-[#22D3EE]'
                    : 'border-[#263859] bg-[#111C33] text-[#CBD5E1] hover:border-[#3B527E] hover:text-[#F8FAFC]'
                }`}
              >
                {cat.name}
              </button>
            );
          })}
        </div>
      </section>

      {/* Symptom Selection Form */}
      <form onSubmit={handleSubmit} className="space-y-6" noValidate>
        <div className="flex flex-col gap-4 rounded-xl border border-[#263859] bg-[#111C33] p-5 sm:p-6">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#263859] pb-4">
            <div>
              <h2 className="text-base font-bold text-[#F8FAFC]">
                2. Pilih Gejala yang Dialami
              </h2>
              <p className="mt-1 text-xs text-[#94A3B8]">
                Centang seluruh gejala yang sesuai agar aturan Forward Chaining memberikan hasil
                seakurat mungkin.
              </p>
            </div>

            {/* Selected count indicator */}
            <div className="flex items-center gap-4">
              <span
                aria-live="polite"
                className="font-mono-tabular text-sm font-semibold text-[#22D3EE]"
              >
                {selectedIds.length} / {MAX_SYMPTOMS_LIMIT} gejala terpilih
              </span>
              {selectedIds.length > 0 ? (
                <button
                  type="button"
                  onClick={handleClearSelection}
                  className="min-h-[44px] rounded-lg border border-[#263859] bg-[#0A1120] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] hover:border-[#FB7185] hover:text-[#FB7185]"
                >
                  Hapus Pilihan
                </button>
              ) : null}
            </div>
          </div>

          {/* Search box */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1">
              <label
                htmlFor="symptom-search-input"
                className="block text-xs font-medium text-[#CBD5E1]"
              >
                Cari gejala berdasarkan kata kunci atau kode
              </label>
              <input
                id="symptom-search-input"
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Contoh: panas, RAM, Wi-Fi, layar biru, atau G01"
                className="mt-1.5 min-h-[44px] w-full rounded-lg border border-[#263859] bg-[#0A1120] px-3.5 py-2 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#22D3EE]"
              />
            </div>
            {searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="min-h-[44px] rounded-lg border border-[#263859] bg-[#0A1120] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:border-[#22D3EE]"
              >
                Reset Pencarian
              </button>
            ) : null}
          </div>

          {/* Symptom list states: Loading / Error / Empty / Populated */}
          {loadingSymptoms ? (
            <div className="grid gap-3 sm:grid-cols-2" aria-busy="true">
              {Array.from({length: 6}).map((_, idx) => (
                <div
                  key={`sym-skel-${idx}`}
                  className="h-24 animate-pulse rounded-lg border border-[#263859] bg-[#0A1120]"
                />
              ))}
            </div>
          ) : symptomsError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#FB7185]/40 bg-[#0A1120] p-5"
            >
              <p className="text-sm font-semibold text-[#FB7185]">
                Gagal memuat daftar gejala
              </p>
              <p className="mt-1 text-sm text-[#CBD5E1]">{symptomsError}</p>
              <button
                type="button"
                onClick={() => void loadSymptoms(selectedCategoryId)}
                className="mt-4 inline-flex min-h-[44px] items-center rounded-lg border border-[#263859] bg-[#182642] px-4 py-2 text-xs font-medium text-[#F8FAFC] hover:border-[#22D3EE]"
              >
                Muat Ulang Gejala
              </button>
            </div>
          ) : filteredSymptoms.length === 0 ? (
            <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-6 text-center text-sm text-[#94A3B8]">
              Tidak ada gejala yang cocok dengan kata kunci pencarian Anda.
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {filteredSymptoms.map((symptom) => {
                const checked = selectedIds.includes(symptom.id);
                const checkboxId = `sym-checkbox-${symptom.id}`;
                return (
                  <label
                    key={symptom.id}
                    htmlFor={checkboxId}
                    className={`flex min-h-[76px] items-start gap-3.5 rounded-lg border p-4 transition-colors ${
                      checked
                        ? 'border-[#22D3EE] bg-[#0D212F]'
                        : 'border-[#263859] bg-[#0A1120] hover:border-[#3B527E]'
                    }`}
                  >
                    <input
                      id={checkboxId}
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSymptom(symptom.id)}
                      className="mt-1 h-5 w-5 shrink-0 rounded border-[#3B527E] bg-[#111C33] accent-[#06B6D4]"
                    />
                    <span className="flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-mono-tabular text-xs font-semibold text-[#14B8A6]">
                          {symptom.id}
                        </span>
                        <span className="text-sm font-semibold text-[#F8FAFC]">
                          {symptom.label}
                        </span>
                      </span>
                      <span className="mt-1 block text-xs leading-relaxed text-[#94A3B8]">
                        {symptom.description}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}

          {/* Save history toggle + Action Bar */}
          <div className="flex flex-col justify-between gap-4 border-t border-[#263859] pt-5 sm:flex-row sm:items-center">
            <label
              htmlFor="save-history-toggle"
              className="inline-flex min-h-[44px] items-center gap-2.5 text-sm text-[#CBD5E1]"
            >
              <input
                id="save-history-toggle"
                type="checkbox"
                checked={saveHistory}
                onChange={(e) => setSaveHistory(e.target.checked)}
                className="h-4 w-4 rounded border-[#3B527E] bg-[#0A1120] accent-[#06B6D4]"
              />
              <span>Simpan hasil ke riwayat diagnosis lokal</span>
            </label>

            <button
              type="submit"
              disabled={submitting || loadingSymptoms}
              className="inline-flex min-h-[48px] items-center justify-center rounded-lg bg-[#06B6D4] px-6 py-3 text-sm font-semibold text-[#04121E] whitespace-nowrap shrink-0 transition-colors hover:bg-[#22D3EE] disabled:opacity-50"
            >
              {submitting ? 'Memproses Inferensi...' : 'Jalankan Diagnosis'}
            </button>
          </div>

          {validationError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#FBBF24]/50 bg-[#0A1120] px-4 py-3 text-sm text-[#FBBF24]"
            >
              {validationError}
            </div>
          ) : null}

          {submitError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#FB7185]/50 bg-[#0A1120] px-4 py-3 text-sm text-[#FB7185]"
            >
              {submitError}
            </div>
          ) : null}
        </div>
      </form>

      {/* Diagnosis Result Panel */}
      {result ? (
        <div ref={resultSectionRef} className="scroll-mt-20 pt-2">
          <DiagnosisResultView
            result={result}
            onResetDiagnosis={handleResetDiagnosis}
            onOpenTools={onOpenTools}
          />
        </div>
      ) : null}
    </div>
  );
}
