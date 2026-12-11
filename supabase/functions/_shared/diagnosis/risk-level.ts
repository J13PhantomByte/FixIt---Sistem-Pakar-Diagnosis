import type {EvidenceItem, MatchedRule, RiskLevel} from './types.ts';

const CRITICAL_DERIVED_FACTS = new Set([
  'F_THERMAL_THROTTLING',
  'F_BOOT_FAILURE',
  'F_KERNEL_CRASH',
  'F_RESOURCE_CONTENTION',
  'F_STORAGE_MEMORY_PRESSURE',
  'F_CPU_THERMAL_THROTTLING',
  'F_DUAL_THERMAL_LOAD',
]);

export function calculateRiskLevel(params: {
  matchedRules: readonly MatchedRule[];
  evidence: readonly EvidenceItem[];
  measuredSensorCount: number;
  hasUserSymptoms?: boolean;
}): RiskLevel {
  const {matchedRules, evidence, measuredSensorCount, hasUserSymptoms = false} = params;

  const fullHighCount = matchedRules.filter(
    (rule) => rule.match_type === 'full' && rule.severity === 'tinggi',
  ).length;
  const criticalEvidenceCount = evidence.filter((item) => item.status === 'critical').length;
  const hasCriticalDerived = matchedRules.some(
    (rule) => rule.match_type === 'full' && CRITICAL_DERIVED_FACTS.has(rule.derived_fact),
  );

  if (
    fullHighCount >= 2 ||
    (fullHighCount >= 1 && (criticalEvidenceCount >= 1 || hasCriticalDerived))
  ) {
    return 'kritis';
  }

  if (
    matchedRules.some((rule) => rule.severity === 'tinggi') ||
    criticalEvidenceCount >= 1
  ) {
    return 'tinggi';
  }

  if (
    matchedRules.some((rule) => rule.severity === 'sedang') ||
    evidence.some((item) => item.status === 'warning')
  ) {
    return 'sedang';
  }

  if (matchedRules.some((rule) => rule.severity === 'rendah')) {
    return 'rendah';
  }

  if (measuredSensorCount === 0 && !hasUserSymptoms) {
    return 'unknown';
  }

  return 'rendah';
}
