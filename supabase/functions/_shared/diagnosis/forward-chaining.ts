import {
  CATEGORY_MAP,
  EDGE_ENGINE_VERSION,
  KNOWLEDGE_BASE_VERSION,
  SYMPTOM_MAP,
  TELEMETRY_SCHEMA_VERSION,
  extractFactsFromTelemetry,
} from './facts.ts';
import {buildRecommendations} from './recommendations.ts';
import {calculateRiskLevel} from './risk-level.ts';
import {RULES} from './rules.ts';
import type {
  DetectedFact,
  ForwardChainingOutput,
  MatchedRule,
  RuleDef,
  SymptomDef,
  TelemetryDiagnosisReport,
  TelemetrySnapshot,
} from './types.ts';

export const MIN_PARTIAL_MATCH_PERCENT = 50.0;
const MAX_INFERENCE_ITERATIONS = 16;

export const FORMULA_EXPLANATION =
  'Tingkat kecocokan dihitung dengan rumus: ' +
  '(Jumlah gejala pengguna yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%. ' +
  'Angka ini menunjukkan persentase pemenuhan syarat aturan IF-THEN, ' +
  'bukan probabilitas statistik atau kepastian mutlak.';

const TELEMETRY_FORMULA_EXPLANATION =
  'Tingkat kecocokan dihitung dengan rumus: ' +
  '(Jumlah fakta telemetri yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%.';

function roundToSingleDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function buildReasonText(
  rule: RuleDef,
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
  selectedSymptomIds: readonly string[],
  categoryId: string | null = null,
): ForwardChainingOutput {
  const dedupedIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of selectedSymptomIds) {
    const cleaned = String(rawId ?? '').trim().toUpperCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      dedupedIds.push(cleaned);
    }
  }

  const validSymptoms: SymptomDef[] = [];
  const unknownSymptoms: string[] = [];

  for (const symId of dedupedIds) {
    const sym = SYMPTOM_MAP.get(symId);
    if (sym) {
      validSymptoms.push(sym);
    } else {
      unknownSymptoms.push(symId);
    }
  }

  const selectedSummary = validSymptoms.map((s) => ({
    id: s.id,
    label: s.label,
    description: s.description,
  }));

  if (validSymptoms.length === 0) {
    return {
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
      derived_facts: [],
    };
  }

  const workingMemory = new Set<string>(validSymptoms.map((s) => s.id));
  const inferenceTrace: string[] = [
    `Langkah 1 (Inisialisasi Fakta): Working memory diisi ${workingMemory.size} fakta gejala (${validSymptoms.map((s) => s.id).join(', ')}).`,
  ];

  const firedFullRuleIds = new Set<string>();
  const derivedFacts: string[] = [];
  let iterations = 0;

  // Bounded fixed-point forward chaining loop (prevents infinite loops on derived facts)
  while (iterations < MAX_INFERENCE_ITERATIONS) {
    iterations += 1;
    let addedFact = false;

    for (const rule of RULES) {
      if (firedFullRuleIds.has(rule.id)) {
        continue;
      }
      const totalConditions = rule.conditions.length;
      if (totalConditions === 0) continue;

      const matchedCount = rule.conditions.filter((cid) => workingMemory.has(cid)).length;
      if (matchedCount === totalConditions) {
        firedFullRuleIds.add(rule.id);
        if (!workingMemory.has(rule.derived_fact)) {
          workingMemory.add(rule.derived_fact);
          derivedFacts.push(rule.derived_fact);
          addedFact = true;
        }
        inferenceTrace.push(
          `Langkah Evaluasi (${rule.id}): Seluruh kondisi (${rule.conditions.join(', ')}) terpenuhi. ` +
            `Menambahkan fakta kesimpulan ${rule.derived_fact} ke working memory.`,
        );
      }
    }

    if (!addedFact) {
      break;
    }
  }

  const candidateResults: MatchedRule[] = [];

  for (const rule of RULES) {
    const matchedIds = rule.conditions.filter((cid) => workingMemory.has(cid));
    const missingIds = rule.conditions.filter((cid) => !workingMemory.has(cid));
    const matchedCount = matchedIds.length;
    const totalConditions = rule.conditions.length;

    if (matchedCount === 0 || totalConditions === 0) {
      continue;
    }

    const matchPercentage = roundToSingleDecimal((matchedCount / totalConditions) * 100);
    const isFullMatch = matchedCount === totalConditions;
    const qualifies = isFullMatch || (matchPercentage >= MIN_PARTIAL_MATCH_PERCENT && matchedCount >= 1);

    if (!qualifies) {
      continue;
    }

    const matchedSymptomsDetail = matchedIds
      .map((cid) => {
        const sym = SYMPTOM_MAP.get(cid);
        return sym ? {id: cid, label: sym.label} : null;
      })
      .filter((item): item is {id: string; label: string} => item !== null);

    const missingSymptomsDetail = missingIds
      .map((cid) => {
        const sym = SYMPTOM_MAP.get(cid);
        return sym ? {id: cid, label: sym.label} : null;
      })
      .filter((item): item is {id: string; label: string} => item !== null);

    if (!isFullMatch) {
      inferenceTrace.push(
        `Langkah Evaluasi (${rule.id}): Terpenuhi sebagian ${matchedCount}/${totalConditions} ` +
          `kondisi (${matchPercentage}%): cocok pada (${matchedIds.join(', ')}).`,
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
    const aFull = a.match_type === 'full' ? 0 : 1;
    const bFull = b.match_type === 'full' ? 0 : 1;
    if (aFull !== bFull) return aFull - bFull;
    if (b.match_percentage !== a.match_percentage) return b.match_percentage - a.match_percentage;
    if (b.matched_count !== a.matched_count) return b.matched_count - a.matched_count;
    const aCat = categoryId && a.category_id === categoryId ? 0 : 1;
    const bCat = categoryId && b.category_id === categoryId ? 0 : 1;
    if (aCat !== bCat) return aCat - bCat;
    return a.rule_id.localeCompare(b.rule_id);
  });

  let status: ForwardChainingOutput['status'];
  let summaryMessage: string;

  if (candidateResults.some((item) => item.match_type === 'full')) {
    status = 'full_match';
    const fullCount = candidateResults.filter((item) => item.match_type === 'full').length;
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
    status,
    category_id: categoryId,
    selected_symptoms: selectedSummary,
    unknown_symptoms: unknownSymptoms,
    matched_rules: candidateResults,
    inference_trace: inferenceTrace,
    formula_explanation: FORMULA_EXPLANATION,
    summary_message: summaryMessage,
    derived_facts: derivedFacts,
  };
}

export function evaluateTelemetryDiagnosis(params: {
  telemetry: TelemetrySnapshot;
  userSymptoms?: readonly string[];
  categoryId?: string | null;
}): TelemetryDiagnosisReport {
  const {telemetry, userSymptoms = [], categoryId = null} = params;

  const extracted = extractFactsFromTelemetry(telemetry);
  const telemetryFacts = extracted.fact_ids;
  const cleanedUserSymptoms: string[] = [];
  for (const raw of userSymptoms) {
    const code = String(raw ?? '').trim().toUpperCase();
    if (code && !cleanedUserSymptoms.includes(code)) {
      cleanedUserSymptoms.push(code);
    }
  }

  const combinedFacts = [...telemetryFacts];
  const combinedDetectedFacts: DetectedFact[] = [...extracted.detected_facts];

  for (const symId of cleanedUserSymptoms) {
    if (!combinedFacts.includes(symId)) {
      combinedFacts.push(symId);
      const sym = SYMPTOM_MAP.get(symId);
      if (sym) {
        combinedDetectedFacts.push({
          fact_id: symId,
          label: sym.label,
          source: 'user_input',
          status: 'info',
        });
      }
    }
  }

  if (combinedFacts.length === 0) {
    const riskLevel = calculateRiskLevel({
      matchedRules: [],
      evidence: extracted.evidence,
      measuredSensorCount: extracted.measured_sensor_count,
      hasUserSymptoms: false,
    });
    const recommendations = buildRecommendations({
      matchedRules: [],
      unsupportedSensors: extracted.unsupported_sensors,
      riskLevel,
    });

    return {
      schema_version: TELEMETRY_SCHEMA_VERSION,
      engine_version: EDGE_ENGINE_VERSION,
      engine_source: 'edge_function',
      knowledge_base_version: KNOWLEDGE_BASE_VERSION,
      source_type: 'telemetry',
      status: 'no_match',
      category_id: categoryId,
      selected_symptoms: [],
      unknown_symptoms: [],
      collected_facts: [],
      detected_facts: [],
      evidence: [],
      unsupported_sensors: extracted.unsupported_sensors,
      matched_rules: [],
      derived_facts: [],
      inference_trace: [
        'Langkah 1 (Pemetaan Telemetri): Tidak ada metrik perangkat keras terukur yang melampaui ambang batas aturan peringatan maupun kritis.',
      ],
      formula_explanation: TELEMETRY_FORMULA_EXPLANATION,
      summary_message:
        'Tidak ada aturan diagnosis yang cocok. Tidak ada ambang batas masalah pada sensor yang terbaca saat pemindaian; hal ini bukan jaminan perangkat bebas dari gangguan pada komponen yang sensornya tidak didukung.',
      risk_level: riskLevel,
      recommendations,
      top_conclusion: null,
      highest_match_pct: 0,
    };
  }

  const fc = runForwardChaining(combinedFacts, categoryId);

  for (const df of fc.derived_facts) {
    combinedDetectedFacts.push({
      fact_id: df,
      label: `Fakta turunan sistem pakar: ${df}`,
      source: 'derived',
      status: 'info',
    });
  }

  let status = fc.status;
  let summaryMessage = fc.summary_message;
  if (fc.matched_rules.length === 0) {
    status = 'no_match';
    summaryMessage =
      'Tidak ada aturan diagnosis yang cocok. Sebagian metrik melewati ambang perhatian, tetapi belum membentuk kombinasi kondisi yang cukup untuk menyimpulkan satu aturan masalah spesifik.';
  }

  const riskLevel = calculateRiskLevel({
    matchedRules: fc.matched_rules,
    evidence: extracted.evidence,
    measuredSensorCount: extracted.measured_sensor_count,
    hasUserSymptoms: cleanedUserSymptoms.length > 0,
  });

  const recommendations = buildRecommendations({
    matchedRules: fc.matched_rules,
    unsupportedSensors: extracted.unsupported_sensors,
    riskLevel,
  });

  const topRule = fc.matched_rules[0] ?? null;

  return {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    engine_version: EDGE_ENGINE_VERSION,
    engine_source: 'edge_function',
    knowledge_base_version: KNOWLEDGE_BASE_VERSION,
    source_type: 'telemetry',
    status,
    category_id: categoryId,
    selected_symptoms: fc.selected_symptoms,
    unknown_symptoms: fc.unknown_symptoms,
    collected_facts: combinedFacts,
    detected_facts: combinedDetectedFacts,
    evidence: extracted.evidence,
    unsupported_sensors: extracted.unsupported_sensors,
    matched_rules: fc.matched_rules,
    derived_facts: fc.derived_facts,
    inference_trace: fc.inference_trace,
    formula_explanation: fc.formula_explanation,
    summary_message: summaryMessage,
    risk_level: riskLevel,
    recommendations,
    top_conclusion: topRule ? topRule.title : null,
    highest_match_pct: topRule ? topRule.match_percentage : 0,
  };
}
