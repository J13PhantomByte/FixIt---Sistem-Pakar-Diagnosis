export type SeverityLevel = 'tinggi' | 'sedang' | 'rendah';

export type RiskLevel = 'kritis' | 'tinggi' | 'sedang' | 'rendah' | 'unknown';

export type DiagnosisStatus =
  | 'full_match'
  | 'partial_match'
  | 'no_match'
  | 'no_valid_symptoms';

export interface CategoryDef {
  id: string;
  name: string;
  description: string;
}

export interface SymptomDef {
  id: string;
  label: string;
  description: string;
  category_ids: readonly string[];
}

export interface RuleDef {
  id: string;
  title: string;
  category_id: string;
  conditions: readonly string[];
  conclusion: string;
  explanation: string;
  solutions: readonly string[];
  severity: SeverityLevel;
  derived_fact: string;
}

export interface SymptomRef {
  id: string;
  label: string;
  description?: string | null;
}

export interface EvidenceItem {
  fact_id: string;
  component: string;
  observed: string;
  threshold: string;
  status: 'critical' | 'warning';
}

export interface DetectedFact {
  fact_id: string;
  label: string;
  source: 'telemetry' | 'user_input' | 'derived';
  component?: string;
  observed?: string;
  threshold?: string;
  status?: 'critical' | 'warning' | 'info';
}

export interface MatchedRule {
  rule_id: string;
  title: string;
  category_id: string;
  category_name: string;
  severity: SeverityLevel;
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

export interface RecommendationItem {
  rule_id: string;
  title: string;
  priority: SeverityLevel;
  steps: string[];
}

export interface TelemetrySectionCpu {
  processor_name?: string | null;
  utilization_percent?: number | null;
  physical_cores?: number | null;
  logical_cores?: number | null;
  frequency_mhz?: number | null;
  temperature_celsius?: number | null;
  status?: string;
  temperature_status?: string;
}

export interface TelemetrySectionRam {
  total_gb?: number | null;
  used_gb?: number | null;
  available_gb?: number | null;
  utilization_percent?: number | null;
  status?: string;
}

export interface TelemetrySectionStorage {
  disk_model?: string | null;
  mount_point?: string;
  total_gb?: number | null;
  used_gb?: number | null;
  available_gb?: number | null;
  utilization_percent?: number | null;
  health_status?: string | null;
  status?: string;
}

export interface TelemetrySectionGpu {
  name?: string | null;
  utilization_percent?: number | null;
  temperature_celsius?: number | null;
  dedicated_memory_gb?: number | null;
  status?: string;
}

export interface TelemetrySectionBattery {
  present?: boolean;
  percent?: number | null;
  charging?: boolean | null;
  health_percent?: number | null;
  status?: string;
  health_status?: string;
}

export interface TelemetrySectionNetwork {
  connected?: boolean | null;
  active_adapter?: string | null;
  upload_kbps?: number | null;
  download_kbps?: number | null;
  status?: string;
}

export interface TelemetrySectionSystem {
  os_family?: string;
  os_name?: string;
  os_version?: string;
  hostname?: string;
  architecture?: string;
  uptime_seconds?: number | null;
}

export interface TelemetrySnapshot {
  collected_at?: string;
  agent_version?: string;
  cpu?: TelemetrySectionCpu;
  ram?: TelemetrySectionRam;
  storage?: TelemetrySectionStorage;
  gpu?: TelemetrySectionGpu;
  battery?: TelemetrySectionBattery;
  network?: TelemetrySectionNetwork;
  system?: TelemetrySectionSystem;
  [key: string]: unknown;
}

export interface FactExtractionResult {
  fact_ids: string[];
  evidence: EvidenceItem[];
  detected_facts: DetectedFact[];
  unsupported_sensors: string[];
  measured_sensor_count: number;
}

export interface ForwardChainingOutput {
  status: DiagnosisStatus;
  category_id: string | null;
  selected_symptoms: Array<{id: string; label: string; description: string}>;
  unknown_symptoms: string[];
  matched_rules: MatchedRule[];
  inference_trace: string[];
  formula_explanation: string;
  summary_message: string;
  derived_facts: string[];
}

export interface TelemetryDiagnosisReport extends ForwardChainingOutput {
  schema_version: string;
  engine_version: string;
  engine_source: 'edge_function';
  knowledge_base_version: string;
  source_type: 'telemetry';
  collected_facts: string[];
  detected_facts: DetectedFact[];
  evidence: EvidenceItem[];
  unsupported_sensors: string[];
  risk_level: RiskLevel;
  recommendations: RecommendationItem[];
  top_conclusion: string | null;
  highest_match_pct: number;
}
