import {CATEGORIES, RULES, SYMPTOMS, type KnowledgeRule} from '../data/knowledgeBase';
import type {
  DiagnosisResponse,
  EvidenceItem,
  HardwareSnapshot,
  MatchedRule,
  Symptom,
  SymptomRef,
} from '../types/fixit';

export const MIN_PARTIAL_MATCH_PERCENT = 50.0;

export const FORMULA_EXPLANATION =
  'Tingkat kecocokan dihitung dengan rumus: ' +
  '(Jumlah gejala pengguna yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%. ' +
  'Angka ini menunjukkan persentase pemenuhan syarat aturan IF-THEN, ' +
  'bukan probabilitas statistik atau kepastian mutlak.';

const TELEMETRY_THRESHOLDS = {
  cpu_high_pct: 85.0,
  cpu_elevated_pct: 75.0,
  ram_high_pct: 85.0,
  ram_elevated_pct: 75.0,
  storage_critical_pct: 90.0,
  storage_warning_pct: 80.0,
  cpu_temp_high_c: 85.0,
  gpu_temp_high_c: 85.0,
  gpu_util_high_pct: 90.0,
  battery_health_low_pct: 60.0,
  battery_critical_pct: 15.0,
  cpu_throttle_freq_mhz: 1200.0,
} as const;

const SYMPTOM_MAP = new Map<string, Symptom>(SYMPTOMS.map((item) => [item.id, item]));
const CATEGORY_MAP = new Map(CATEGORIES.map((item) => [item.id, item]));

function buildReasonText(
  rule: KnowledgeRule,
  matchedLabels: string[],
  missingLabels: string[],
  isFullMatch: boolean,
): string {
  const matchedJoined = matchedLabels.join('; ');
  if (isFullMatch) {
    return (
      `Aturan ${rule.id} terpenuhi penuh karena seluruh ${rule.conditions.length} kondisi ` +
      `cocok dengan gejala yang Anda pilih (${matchedJoined}). ${rule.explanation}`
    );
  }
  const missingJoined = missingLabels.join('; ');
  return (
    `Aturan ${rule.id} terpenuhi sebagian (${matchedLabels.length} dari ${rule.conditions.length} kondisi): ` +
    `gejala yang cocok meliputi (${matchedJoined}). ` +
    `Kondisi lain pada aturan ini yang belum Anda laporkan: (${missingJoined}). ${rule.explanation}`
  );
}

export function runForwardChaining(
  selectedSymptomIds: string[],
  categoryId: string | null = null,
): DiagnosisResponse {
  const dedupedIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of selectedSymptomIds) {
    const cleaned = rawId.trim().toUpperCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      dedupedIds.push(cleaned);
    }
  }

  const validSymptoms: Symptom[] = [];
  const unknownSymptoms: string[] = [];

  for (const symId of dedupedIds) {
    const symptom = SYMPTOM_MAP.get(symId);
    if (symptom) {
      validSymptoms.push(symptom);
    } else {
      unknownSymptoms.push(symId);
    }
  }

  const selectedSummary: SymptomRef[] = validSymptoms.map((s) => ({
    id: s.id,
    label: s.label,
    description: s.description,
  }));

  if (validSymptoms.length === 0) {
    return {
      history_id: null,
      created_at: null,
      source_type: 'manual',
      status: 'no_valid_symptoms',
      category_id: categoryId,
      selected_symptoms: [],
      unknown_symptoms: unknownSymptoms,
      matched_rules: [],
      inference_trace: [
        'Working memory tidak menerima fakta gejala yang terdaftar pada basis pengetahuan.',
      ],
      formula_explanation: FORMULA_EXPLANATION,
      summary_message:
        'Tidak ada gejala valid yang ditemukan dalam basis pengetahuan. Periksa kembali pilihan gejala Anda sebelum menjalankan diagnosis.',
    };
  }

  const workingMemory = new Set<string>(validSymptoms.map((s) => s.id));
  const inferenceTrace: string[] = [
    `Langkah 1 (Inisialisasi Fakta): Working memory diisi ${workingMemory.size} fakta gejala (${validSymptoms.map((s) => s.id).join(', ')}).`,
  ];

  const candidateResults: MatchedRule[] = [];

  for (const rule of RULES) {
    const matchedIds = rule.conditions.filter((cid) => workingMemory.has(cid));
    const missingIds = rule.conditions.filter((cid) => !workingMemory.has(cid));
    const matchedCount = matchedIds.length;
    const totalConditions = rule.conditions.length;

    if (matchedCount === 0 || totalConditions === 0) {
      continue;
    }

    const matchPercentage = Math.round((matchedCount / totalConditions) * 1000) / 10;
    const isFullMatch = matchedCount === totalConditions;
    const qualifies =
      isFullMatch || (matchPercentage >= MIN_PARTIAL_MATCH_PERCENT && matchedCount >= 1);

    if (!qualifies) {
      continue;
    }

    const matchedSymptomsDetail: SymptomRef[] = matchedIds
      .map((cid) => SYMPTOM_MAP.get(cid))
      .filter((s): s is Symptom => Boolean(s))
      .map((s) => ({id: s.id, label: s.label}));

    const missingSymptomsDetail: SymptomRef[] = missingIds
      .map((cid) => SYMPTOM_MAP.get(cid))
      .filter((s): s is Symptom => Boolean(s))
      .map((s) => ({id: s.id, label: s.label}));

    if (isFullMatch && !workingMemory.has(rule.derived_fact)) {
      workingMemory.add(rule.derived_fact);
      inferenceTrace.push(
        `Langkah Evaluasi (${rule.id}): Seluruh kondisi (${rule.conditions.join(', ')}) terpenuhi. Menambahkan fakta kesimpulan ${rule.derived_fact} ke working memory.`,
      );
    } else {
      inferenceTrace.push(
        `Langkah Evaluasi (${rule.id}): Terpenuhi sebagian ${matchedCount}/${totalConditions} kondisi (${matchPercentage}%): cocok pada (${matchedIds.join(', ')}).`,
      );
    }

    const categoryObj = CATEGORY_MAP.get(rule.category_id);
    candidateResults.push({
      rule_id: rule.id,
      title: rule.title,
      category_id: rule.category_id,
      category_name: categoryObj?.name ?? rule.category_id,
      severity: rule.severity,
      match_type: isFullMatch ? 'full' : 'partial',
      match_label: isFullMatch ? 'Terpenuhi Penuh' : 'Terpenuhi Sebagian',
      match_percentage: matchPercentage,
      matched_count: matchedCount,
      total_conditions: totalConditions,
      matched_symptoms: matchedSymptomsDetail,
      missing_symptoms: missingSymptomsDetail,
      conclusion: rule.conclusion,
      reason: buildReasonText(
        rule,
        matchedSymptomsDetail.map((item) => item.label),
        missingSymptomsDetail.map((item) => item.label),
        isFullMatch,
      ),
      solutions: [...rule.solutions],
      derived_fact: rule.derived_fact,
    });
  }

  candidateResults.sort((a, b) => {
    if (a.match_type !== b.match_type) {
      return a.match_type === 'full' ? -1 : 1;
    }
    if (a.match_percentage !== b.match_percentage) {
      return b.match_percentage - a.match_percentage;
    }
    if (a.matched_count !== b.matched_count) {
      return b.matched_count - a.matched_count;
    }
    if (categoryId) {
      const aCat = a.category_id === categoryId ? 0 : 1;
      const bCat = b.category_id === categoryId ? 0 : 1;
      if (aCat !== bCat) return aCat - bCat;
    }
    return a.rule_id.localeCompare(b.rule_id);
  });

  let status: DiagnosisResponse['status'];
  let summaryMessage: string;

  const fullCount = candidateResults.filter((item) => item.match_type === 'full').length;
  if (fullCount > 0) {
    status = 'full_match';
    summaryMessage =
      `Ditemukan ${fullCount} aturan yang terpenuhi penuh dan ${candidateResults.length} total ` +
      'kemungkinan penyebab berdasarkan pencocokan Forward Chaining.';
  } else if (candidateResults.length > 0) {
    status = 'partial_match';
    summaryMessage =
      `Ditemukan ${candidateResults.length} aturan yang terpenuhi sebagian (minimal ${Math.trunc(MIN_PARTIAL_MATCH_PERCENT)}% kondisi cocok). ` +
      'Periksa gejala tambahan pada masing-masing aturan untuk memastikan penyebab utama.';
  } else {
    status = 'no_match';
    inferenceTrace.push(
      `Langkah Akhir: Tidak ada aturan pada basis pengetahuan yang mencapai ambang batas kecocokan ${Math.trunc(MIN_PARTIAL_MATCH_PERCENT)}%.`,
    );
    summaryMessage =
      'Belum ada aturan dalam basis pengetahuan yang cukup cocok dengan kombinasi gejala yang dipilih. ' +
      'Tambahkan gejala lain yang paling mendekati kondisi perangkat Anda atau periksa halaman Alat Bantu Diagnosis.';
  }

  return {
    history_id: null,
    created_at: new Date().toISOString(),
    source_type: 'manual',
    status,
    category_id: categoryId,
    selected_symptoms: selectedSummary,
    unknown_symptoms: unknownSymptoms,
    matched_rules: candidateResults,
    inference_trace: inferenceTrace,
    formula_explanation: FORMULA_EXPLANATION,
    summary_message: summaryMessage,
  };
}

export function extractFactsFromTelemetry(telemetry: HardwareSnapshot): {
  factIds: string[];
  evidence: EvidenceItem[];
  unsupportedSensors: string[];
} {
  const factIds: string[] = [];
  const evidence: EvidenceItem[] = [];
  const unsupportedSensors: string[] = [];

  const addFact = (
    factId: string,
    component: string,
    observed: string,
    threshold: string,
    status: string,
  ) => {
    if (!factIds.includes(factId)) {
      factIds.push(factId);
    }
    evidence.push({fact_id: factId, component, observed, threshold, status});
  };

  const cpu = telemetry.cpu;
  if (cpu.utilization_percent == null) {
    unsupportedSensors.push('Utilisasi CPU');
  } else {
    if (cpu.utilization_percent >= TELEMETRY_THRESHOLDS.cpu_high_pct) {
      addFact(
        'T01',
        'CPU',
        `Utilisasi CPU ${cpu.utilization_percent.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.cpu_high_pct.toFixed(0)}%`,
        'critical',
      );
    } else if (cpu.utilization_percent >= TELEMETRY_THRESHOLDS.cpu_elevated_pct) {
      addFact(
        'T02',
        'CPU',
        `Utilisasi CPU ${cpu.utilization_percent.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.cpu_elevated_pct.toFixed(0)}%`,
        'warning',
      );
    }
    if (
      cpu.utilization_percent >= TELEMETRY_THRESHOLDS.cpu_elevated_pct &&
      cpu.frequency_mhz != null &&
      cpu.frequency_mhz <= TELEMETRY_THRESHOLDS.cpu_throttle_freq_mhz
    ) {
      addFact(
        'T13',
        'CPU',
        `Frekuensi CPU ${cpu.frequency_mhz.toFixed(0)} MHz saat beban ${cpu.utilization_percent.toFixed(1)}%`,
        `<= ${TELEMETRY_THRESHOLDS.cpu_throttle_freq_mhz.toFixed(0)} MHz saat beban tinggi`,
        'warning',
      );
    }
  }

  if (cpu.temperature_celsius == null) {
    unsupportedSensors.push('Suhu CPU');
  } else if (cpu.temperature_celsius >= TELEMETRY_THRESHOLDS.cpu_temp_high_c) {
    addFact(
      'G06',
      'Suhu CPU',
      `Suhu CPU ${cpu.temperature_celsius.toFixed(1)}°C`,
      `>= ${TELEMETRY_THRESHOLDS.cpu_temp_high_c.toFixed(0)}°C`,
      'critical',
    );
  }

  const ram = telemetry.ram;
  if (ram.utilization_percent == null) {
    unsupportedSensors.push('Utilisasi RAM');
  } else if (ram.utilization_percent >= TELEMETRY_THRESHOLDS.ram_high_pct) {
    addFact(
      'G02',
      'RAM',
      `Utilisasi RAM ${ram.utilization_percent.toFixed(1)}%`,
      `>= ${TELEMETRY_THRESHOLDS.ram_high_pct.toFixed(0)}%`,
      'critical',
    );
  } else if (ram.utilization_percent >= TELEMETRY_THRESHOLDS.ram_elevated_pct) {
    addFact(
      'T04',
      'RAM',
      `Utilisasi RAM ${ram.utilization_percent.toFixed(1)}%`,
      `>= ${TELEMETRY_THRESHOLDS.ram_elevated_pct.toFixed(0)}%`,
      'warning',
    );
  }

  const storage = telemetry.storage;
  if (storage.utilization_percent == null) {
    unsupportedSensors.push('Utilisasi Penyimpanan');
  } else if (storage.utilization_percent >= TELEMETRY_THRESHOLDS.storage_critical_pct) {
    addFact(
      'G05',
      'Penyimpanan',
      `Kapasitas disk terpakai ${storage.utilization_percent.toFixed(1)}%`,
      `>= ${TELEMETRY_THRESHOLDS.storage_critical_pct.toFixed(0)}%`,
      'critical',
    );
    addFact(
      'T06',
      'Penyimpanan',
      `Kapasitas disk terpakai ${storage.utilization_percent.toFixed(1)}%`,
      `>= ${TELEMETRY_THRESHOLDS.storage_warning_pct.toFixed(0)}%`,
      'warning',
    );
  } else if (storage.utilization_percent >= TELEMETRY_THRESHOLDS.storage_warning_pct) {
    addFact(
      'T06',
      'Penyimpanan',
      `Kapasitas disk terpakai ${storage.utilization_percent.toFixed(1)}%`,
      `>= ${TELEMETRY_THRESHOLDS.storage_warning_pct.toFixed(0)}%`,
      'warning',
    );
  }

  const gpu = telemetry.gpu;
  if (gpu.temperature_celsius == null) {
    unsupportedSensors.push('Suhu GPU');
  } else if (gpu.temperature_celsius >= TELEMETRY_THRESHOLDS.gpu_temp_high_c) {
    addFact(
      'T08',
      'GPU',
      `Suhu GPU ${gpu.temperature_celsius.toFixed(1)}°C`,
      `>= ${TELEMETRY_THRESHOLDS.gpu_temp_high_c.toFixed(0)}°C`,
      'critical',
    );
  }

  if (gpu.utilization_percent == null) {
    unsupportedSensors.push('Utilisasi GPU');
  } else if (gpu.utilization_percent >= TELEMETRY_THRESHOLDS.gpu_util_high_pct) {
    addFact(
      'T09',
      'GPU',
      `Utilisasi GPU ${gpu.utilization_percent.toFixed(1)}%`,
      `>= ${TELEMETRY_THRESHOLDS.gpu_util_high_pct.toFixed(0)}%`,
      'warning',
    );
  }

  const battery = telemetry.battery;
  if (!battery.present) {
    unsupportedSensors.push('Baterai (tidak terdeteksi / PC desktop)');
  } else {
    if (battery.health_percent == null) {
      unsupportedSensors.push('Kesehatan Baterai (Battery Health)');
    } else if (battery.health_percent <= TELEMETRY_THRESHOLDS.battery_health_low_pct) {
      addFact(
        'T10',
        'Baterai',
        `Kesehatan baterai ${battery.health_percent.toFixed(1)}%`,
        `<= ${TELEMETRY_THRESHOLDS.battery_health_low_pct.toFixed(0)}%`,
        'warning',
      );
    }

    if (
      battery.percent != null &&
      battery.charging === false &&
      battery.percent <= TELEMETRY_THRESHOLDS.battery_critical_pct
    ) {
      addFact(
        'T11',
        'Baterai',
        `Daya baterai ${battery.percent.toFixed(1)}% tanpa charger`,
        `<= ${TELEMETRY_THRESHOLDS.battery_critical_pct.toFixed(0)}% (tidak mengisi)`,
        'critical',
      );
    }
  }

  const network = telemetry.network;
  if (network.connected === false) {
    addFact(
      'T12',
      'Jaringan',
      'Koneksi jaringan berstatus terputus',
      'connected == false',
      'warning',
    );
    if (!network.active_adapter) {
      addFact(
        'T14',
        'Jaringan',
        'Tidak ada adapter jaringan aktif',
        'active_adapter == null',
        'warning',
      );
    }
  }

  return {factIds, evidence, unsupportedSensors};
}

export function diagnoseTelemetrySnapshot(telemetry: HardwareSnapshot): DiagnosisResponse {
  const diagnosisId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const evaluatedAt = new Date().toISOString();
  const {factIds, evidence, unsupportedSensors} = extractFactsFromTelemetry(telemetry);

  if (factIds.length === 0) {
    return {
      diagnosis_id: diagnosisId,
      timestamp: evaluatedAt,
      history_id: null,
      created_at: evaluatedAt,
      source_type: 'telemetry',
      status: 'no_match',
      category_id: null,
      selected_symptoms: [],
      unknown_symptoms: [],
      collected_facts: [],
      evidence: [],
      unsupported_sensors: unsupportedSensors,
      matched_rules: [],
      inference_trace: [
        'Langkah 1 (Pemetaan Telemetri): Tidak ada metrik perangkat keras terukur yang melampaui ambang batas aturan peringatan maupun kritis.',
      ],
      formula_explanation:
        'Tingkat kecocokan dihitung dengan rumus: (Jumlah fakta telemetri yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%.',
      summary_message:
        'Tidak ada aturan diagnosis yang cocok. ' +
        'Tidak ada ambang batas masalah pada sensor yang terbaca saat pemindaian; ' +
        'hal ini bukan jaminan perangkat bebas dari gangguan pada komponen yang sensornya tidak didukung.',
    };
  }

  const fcResult = runForwardChaining(factIds, null);
  const matchedRules = fcResult.matched_rules;

  if (matchedRules.length === 0) {
    fcResult.status = 'no_match';
    fcResult.summary_message =
      'Tidak ada aturan diagnosis yang cocok. ' +
      'Sebagian metrik melewati ambang perhatian, tetapi belum membentuk kombinasi kondisi ' +
      'yang cukup untuk menyimpulkan satu aturan masalah spesifik.';
  }

  return {
    ...fcResult,
    diagnosis_id: diagnosisId,
    timestamp: evaluatedAt,
    created_at: evaluatedAt,
    source_type: 'telemetry',
    collected_facts: factIds,
    evidence,
    unsupported_sensors: unsupportedSensors,
  };
}
