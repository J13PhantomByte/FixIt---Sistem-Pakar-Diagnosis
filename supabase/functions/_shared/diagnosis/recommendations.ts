import type {MatchedRule, RecommendationItem, RiskLevel} from './types.ts';

export function buildRecommendations(params: {
  matchedRules: readonly MatchedRule[];
  unsupportedSensors: readonly string[];
  riskLevel: RiskLevel;
}): RecommendationItem[] {
  const {matchedRules, unsupportedSensors, riskLevel} = params;

  const items: RecommendationItem[] = matchedRules.map((rule) => ({
    rule_id: rule.rule_id,
    title: rule.title,
    priority: rule.severity,
    steps: [...rule.solutions],
  }));

  if (items.length === 0) {
    const fallbackSteps: string[] = [];
    if (riskLevel === 'unknown' || unsupportedSensors.length > 0) {
      fallbackSteps.push(
        'Beberapa sensor perangkat keras tidak terbaca pada perangkat ini; gunakan utilitas resmi seperti HWiNFO atau CrystalDiskInfo pada halaman Alat Bantu OS untuk pemeriksaan tambahan.',
      );
    }
    fallbackSteps.push(
      'Tidak ada aturan masalah spesifik yang terpenuhi dari ambang batas sensor saat ini. Jika Anda mengalami gejala subjektif (misalnya freeze, BSOD, atau aplikasi crash), jalankan diagnosis lanjutan dengan memilih gejala tambahan.',
    );
    items.push({
      rule_id: 'INFO',
      title: 'Tindak Lanjut Pemeriksaan Perangkat',
      priority: 'rendah',
      steps: fallbackSteps,
    });
  }

  return items;
}
