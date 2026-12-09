export type AppRoute = 'beranda' | 'diagnosis' | 'alat' | 'riwayat';

export type OsFamily = 'windows' | 'macos' | 'linux';

export interface Category {
  id: string;
  name: string;
  description: string;
}

export interface Symptom {
  id: string;
  label: string;
  description: string;
  category_ids: string[];
}

export interface SymptomRef {
  id: string;
  label: string;
  description?: string | null;
}

export interface MatchedRule {
  rule_id: string;
  title: string;
  category_id: string;
  category_name: string;
  severity: 'tinggi' | 'sedang' | 'rendah' | string;
  match_type: 'full' | 'partial';
  match_label: string;
  match_percentage: number;
  matched_count: number;
  total_conditions: number;
  matched_symptoms: SymptomRef[];
  missing_symptoms: SymptomRef[];
  conclusion: string;
  reason: string;
  solutions: string[];
  derived_fact: string;
}

export interface DiagnosisResponse {
  history_id: string | null;
  created_at: string | null;
  status: 'full_match' | 'partial_match' | 'no_match' | 'no_valid_symptoms';
  category_id: string | null;
  selected_symptoms: SymptomRef[];
  unknown_symptoms: string[];
  matched_rules: MatchedRule[];
  inference_trace: string[];
  formula_explanation: string;
  summary_message: string;
}

export interface DiagnosticTool {
  id: string;
  os_family: OsFamily;
  name: string;
  tool_type: string;
  purpose: string;
  when_to_use: string;
  official_url: string;
  official_source_label: string;
}

export interface HistorySummaryItem {
  id: string;
  category_id: string | null;
  status: string;
  symptom_count: number;
  selected_symptoms: SymptomRef[];
  matched_rule_count: number;
  matched_rule_ids: string[];
  top_conclusion: string | null;
  highest_match_pct: number;
  summary_message: string;
  created_at: string;
}

export interface HistoryRecordDetail {
  id: string;
  category_id: string | null;
  status: string;
  selected_symptoms: SymptomRef[];
  unknown_symptoms: string[];
  matched_rules: MatchedRule[];
  inference_trace: string[];
  summary_message: string;
  top_conclusion: string | null;
  highest_match_pct: number;
  created_at: string;
}

export interface RuleOverview {
  id: string;
  title: string;
  category_id: string;
  condition_ids: string[];
  severity: string;
}
