import assert from 'node:assert/strict';
import test from 'node:test';
import {RULES, SYMPTOMS} from '../data/knowledgeBase.ts';
import type {HardwareSnapshot} from '../types/fixit.ts';
import {diagnoseTelemetrySnapshot, runForwardChaining} from './forwardChaining.ts';

function makeBaseTelemetry(overrides?: Partial<HardwareSnapshot>): HardwareSnapshot {
  const base: HardwareSnapshot = {
    collected_at: '2026-12-10T08:00:00Z',
    agent_version: '1.1.0',
    cpu: {
      processor_name: 'Intel Core i5-1240P',
      utilization_percent: 18,
      physical_cores: 4,
      logical_cores: 8,
      frequency_mhz: 2400,
      temperature_celsius: 54,
      status: 'normal',
      temperature_status: 'normal',
    },
    ram: {
      total_gb: 16,
      used_gb: 5.5,
      available_gb: 10.5,
      utilization_percent: 34.4,
      status: 'normal',
    },
    storage: {
      disk_model: 'NVMe SSD',
      mount_point: 'C:\\',
      total_gb: 512,
      used_gb: 180,
      available_gb: 332,
      utilization_percent: 35.2,
      status: 'normal',
    },
    gpu: {
      name: null,
      utilization_percent: null,
      temperature_celsius: null,
      dedicated_memory_gb: null,
      status: 'unsupported',
    },
    battery: {
      present: false,
      percent: null,
      charging: null,
      health_percent: null,
      status: 'unsupported',
      health_status: 'unsupported',
    },
    network: {
      connected: true,
      active_adapter: 'Wi-Fi',
      upload_kbps: 12,
      download_kbps: 45,
      status: 'normal',
    },
    system: {
      os_family: 'windows',
      os_name: 'Windows 11',
      os_version: '10.0.22631',
      hostname: 'FIXIT-PC',
      architecture: 'AMD64',
      uptime_seconds: 3600,
    },
  };
  return {
    ...base,
    ...overrides,
    cpu: {...base.cpu, ...(overrides?.cpu ?? {})},
    ram: {...base.ram, ...(overrides?.ram ?? {})},
    storage: {...base.storage, ...(overrides?.storage ?? {})},
    gpu: {...base.gpu, ...(overrides?.gpu ?? {})},
    battery: {...base.battery, ...(overrides?.battery ?? {})},
    network: {...base.network, ...(overrides?.network ?? {})},
    system: {...base.system, ...(overrides?.system ?? {})},
  };
}

test('Knowledge Base contains full 19 rules and 41+ symptoms/telemetry facts', () => {
  assert.equal(RULES.length, 19);
  assert.ok(SYMPTOMS.length >= 41);
});

test('Forward Chaining evaluates full match, partial match, unknown symptoms, and <50% threshold', () => {
  const full = runForwardChaining(['G01', 'G02', 'G03'], 'performa');
  assert.equal(full.status, 'full_match');
  assert.equal(full.matched_rules[0]?.rule_id, 'R01');
  assert.equal(full.matched_rules[0]?.match_percentage, 100);
  assert.equal(full.matched_rules[0]?.derived_fact, 'F_RAM_OVERLOAD');

  // 1 of 3 conditions (33.3% < 50% threshold) must return no_match
  const belowThreshold = runForwardChaining(['G03']);
  assert.equal(belowThreshold.status, 'no_match');
  assert.equal(belowThreshold.matched_rules.length, 0);

  // Unknown symptoms rejected safely
  const unknown = runForwardChaining(['G999', '<script>']);
  assert.equal(unknown.status, 'no_valid_symptoms');
  assert.deepEqual(unknown.unknown_symptoms, ['G999', '<SCRIPT>']);
});

test('diagnoseTelemetrySnapshot maps CPU/RAM/thermal telemetry cleanly and reports unsupported sensors', () => {
  const overload = makeBaseTelemetry({
    cpu: {
      processor_name: 'Intel Core i7',
      utilization_percent: 94,
      physical_cores: 8,
      logical_cores: 16,
      frequency_mhz: 2800,
      temperature_celsius: 62,
      status: 'critical',
      temperature_status: 'normal',
    },
    ram: {
      total_gb: 16,
      used_gb: 14.6,
      available_gb: 1.4,
      utilization_percent: 91,
      status: 'critical',
    },
  });
  const resOverload = diagnoseTelemetrySnapshot(overload);
  assert.equal(resOverload.status, 'full_match');
  assert.equal(resOverload.source_type, 'telemetry');
  assert.ok(resOverload.matched_rules.some((r) => r.rule_id === 'R13'));
  assert.ok((resOverload.unsupported_sensors ?? []).length >= 2);

  // Normal readings must return no_match without claiming healthy hardware
  const normal = makeBaseTelemetry();
  const resNormal = diagnoseTelemetrySnapshot(normal);
  assert.equal(resNormal.status, 'no_match');
  assert.ok(resNormal.summary_message.startsWith('Tidak ada aturan diagnosis yang cocok.'));
});
