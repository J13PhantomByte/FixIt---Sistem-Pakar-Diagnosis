export type AppRoute = 'beranda' | 'diagnosis' | 'agent' | 'alat' | 'riwayat' | 'reset-password';

export type OsFamily = 'windows' | 'macos' | 'linux';

export type SensorStatus = 'normal' | 'warning' | 'critical' | 'unsupported' | 'unknown';

export type RiskLevel = 'kritis' | 'tinggi' | 'sedang' | 'rendah' | 'unknown';

export type DiagnosisJobStatus =
  | 'pending'
  | 'waiting_for_agent'
  | 'claimed'
  | 'collecting'
  | 'uploading'
  | 'processing'
  | 'running'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled';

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

export interface EvidenceItem {
  fact_id: string;
  component: string;
  observed: string;
  threshold: string;
  status: string;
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

export interface DetectedFact {
  fact_id: string;
  label: string;
  source: 'telemetry' | 'user_input' | 'derived';
  component?: string;
  observed?: string;
  threshold?: string;
  status?: 'critical' | 'warning' | 'info';
}

export interface RecommendationItem {
  rule_id: string;
  title: string;
  priority: 'tinggi' | 'sedang' | 'rendah' | string;
  steps: string[];
}

export interface DiagnosisResponse {
  diagnosis_id?: string | null;
  timestamp?: string | null;
  history_id: string | null;
  created_at: string | null;
  source_type?: string;
  status: 'full_match' | 'partial_match' | 'no_match' | 'no_valid_symptoms';
  risk_level?: RiskLevel | null;
  engine_version?: string | null;
  engine_source?: string | null;
  category_id: string | null;
  selected_symptoms: SymptomRef[];
  unknown_symptoms: string[];
  collected_facts?: string[];
  detected_facts?: DetectedFact[];
  evidence?: EvidenceItem[];
  unsupported_sensors?: string[];
  matched_rules: MatchedRule[];
  recommendations?: RecommendationItem[];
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
  source_type?: string;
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
  source_type?: string;
  status: string;
  selected_symptoms: SymptomRef[];
  unknown_symptoms: string[];
  matched_rules: MatchedRule[];
  inference_trace: string[];
  evidence?: EvidenceItem[];
  unsupported_sensors?: string[];
  telemetry_snapshot?: HardwareSnapshot | null;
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

export interface CpuTelemetry {
  processor_name: string | null;
  utilization_percent: number | null;
  physical_cores: number | null;
  logical_cores: number | null;
  frequency_mhz: number | null;
  temperature_celsius: number | null;
  status: SensorStatus;
  temperature_status: SensorStatus;
}

export interface RamTelemetry {
  total_gb: number | null;
  used_gb: number | null;
  available_gb: number | null;
  utilization_percent: number | null;
  status: SensorStatus;
}

export interface StorageTelemetry {
  disk_model: string | null;
  mount_point: string;
  total_gb: number | null;
  used_gb: number | null;
  available_gb: number | null;
  utilization_percent: number | null;
  status: SensorStatus;
}

export interface GpuTelemetry {
  name: string | null;
  utilization_percent: number | null;
  temperature_celsius: number | null;
  dedicated_memory_gb: number | null;
  status: SensorStatus;
}

export interface BatteryTelemetry {
  present: boolean;
  percent: number | null;
  charging: boolean | null;
  health_percent: number | null;
  status: SensorStatus;
  health_status: SensorStatus;
}

export interface NetworkTelemetry {
  connected: boolean;
  active_adapter: string | null;
  upload_kbps: number | null;
  download_kbps: number | null;
  status: SensorStatus;
}

export interface SystemTelemetry {
  os_family: OsFamily | 'unknown';
  os_name: string;
  os_version: string;
  hostname: string;
  architecture: string;
  uptime_seconds: number | null;
}

export interface HardwareSnapshot {
  collected_at: string;
  agent_version: string;
  cpu: CpuTelemetry;
  ram: RamTelemetry;
  storage: StorageTelemetry;
  gpu: GpuTelemetry;
  battery: BatteryTelemetry;
  network: NetworkTelemetry;
  system: SystemTelemetry;
}

export interface ReleaseAssetInfo {
  name: string;
  download_url: string;
  size_bytes: number | null;
}

export interface AgentReleaseInfo {
  published: boolean;
  repo_url: string;
  releases_page_url: string;
  version: string;
  tag_name: string | null;
  published_at: string | null;
  windows_installer: ReleaseAssetInfo | null;
  windows_portable: ReleaseAssetInfo | null;
  linux_status: string;
  macos_status: string;
  status_message: string;
}

export interface CloudUser {
  id: string;
  email: string;
  display_name: string;
  role: string;
  created_at: string;
}

export interface CloudAuthResponse {
  user: CloudUser;
  access_token: string;
  expires_at: string;
}

export interface CloudDevice {
  id: string;
  user_id: string;
  device_name: string;
  os_family: string;
  os_name: string;
  os_version: string;
  architecture: string;
  hostname: string;
  processor_name: string | null;
  agent_version: string;
  status: 'active' | 'offline' | 'revoked' | string;
  claim_status?: 'unclaimed' | 'guest_claimed' | 'account_linked' | string;
  is_online: boolean;
  effective_online: boolean;
  heartbeat_timeout_seconds: number;
  paired_at: string;
  claimed_at?: string | null;
  last_seen_at: string;
  last_sync_at: string | null;
  latest_telemetry?: HardwareSnapshot | null;
  latest_telemetry_at?: string | null;
  revoked_at: string | null;
  diagnoses_count?: number;
}

export interface GuestSessionInfo {
  device_id: string;
  device_name: string;
  guest_session_token: string;
  realtime_topic: string;
  expires_at: string;
}

export interface ClaimDeviceResponse {
  mode: 'guest_claimed' | 'account_linked';
  device_id: string;
  device_name: string;
  operating_system: string;
  os_family: string;
  claim_status: string;
  guest_session_token?: string;
  realtime_topic?: string;
  expires_at?: string;
}

export interface GuestHubStatusResponse {
  device: CloudDevice;
  jobs: DiagnosisJob[];
  diagnoses: CloudDiagnosisSummary[];
  total_synced_diagnoses: number;
  realtime_topic: string;
  expires_at: string;
  server_time: string;
}

export interface LinkDeviceResponse {
  linked: boolean;
  device_id: string;
  device_name: string;
  claim_status: string;
  migrated_diagnoses_count: number;
}

export interface CloudPairingCodeResponse {
  pairing_code: string;
  expires_at: string;
  expires_in_seconds: number;
  device_label: string | null;
}

export interface DiagnosisJob {
  id: string;
  user_id: string | null;
  device_id: string | null;
  guest_session_id?: string | null;
  category_id: string | null;
  requested_symptoms: string[];
  status: DiagnosisJobStatus;
  requested_at: string;
  claimed_at: string | null;
  started_at: string | null;
  telemetry_received_at?: string | null;
  processing_started_at?: string | null;
  completed_at: string | null;
  expires_at: string;
  result_id: string | null;
  error_code: string | null;
  error_message: string | null;
  engine_version?: string | null;
  knowledge_base_version?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateScanResponse {
  scan_session_id: string;
  status: DiagnosisJobStatus;
  device_id: string | null;
  category_id: string | null;
  requested_symptoms: string[];
  requested_at: string;
  expires_at: string;
  claim_token: string | null;
  claim_uri: string | null;
  claim_expires_at: string | null;
  guest_session_token: string | null;
  realtime_topic: string | null;
  job: DiagnosisJob;
}

export interface ScanStatusResponse {
  scan_session: DiagnosisJob;
  device: CloudDevice | null;
  report: CloudDiagnosisDetail | null;
  server_time: string;
}

export interface CloudSyncStatusResponse {
  scope?: string;
  total_devices: number;
  active_devices: number;
  online_devices: number;
  total_synced_diagnoses: number;
  last_synced_at: string | null;
  devices: CloudDevice[];
}

export interface CloudDiagnosisSummary {
  id: string;
  device_id: string;
  device_name: string;
  device_os_name: string;
  hostname: string;
  category_id: string | null;
  source_type: string;
  status: string;
  risk_level?: RiskLevel | null;
  engine_version?: string | null;
  engine_source?: string | null;
  agent_version: string | null;
  knowledge_base_version: string | null;
  symptom_count: number;
  selected_symptoms: SymptomRef[];
  matched_rule_count: number;
  matched_rule_ids: string[];
  top_conclusion: string | null;
  highest_match_pct: number;
  summary_message: string;
  diagnosed_at: string;
  synced_at: string;
  created_at: string;
}

export interface CloudDiagnosisDetail extends CloudDiagnosisSummary {
  diagnosis_id: string;
  unknown_symptoms: string[];
  collected_facts: string[];
  detected_facts?: DetectedFact[];
  recommendations?: RecommendationItem[];
  evidence: EvidenceItem[];
  unsupported_sensors: string[];
  telemetry_snapshot: HardwareSnapshot | null;
  matched_rules: MatchedRule[];
  inference_trace: string[];
  formula_explanation: string;
}
