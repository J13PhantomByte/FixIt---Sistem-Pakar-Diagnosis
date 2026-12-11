import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {validateTelemetryPayload} from '../../supabase/functions/_shared/diagnosis/facts.ts';
import {
  evaluateTelemetryDiagnosis,
  runForwardChaining,
} from '../../supabase/functions/_shared/diagnosis/forward-chaining.ts';
import type {TelemetrySnapshot} from '../../supabase/functions/_shared/diagnosis/types.ts';

interface PythonRuleSummary {
  rule_id: string;
  match_type: string;
  match_percentage: number;
  matched_count: number;
  total_conditions: number;
  derived_fact: string;
}

interface PythonEngineOutput {
  status: string;
  unknown_symptoms?: string[];
  collected_facts?: string[];
  unsupported_sensors?: string[];
  matched_rules: PythonRuleSummary[];
}

function runPythonForwardChaining(
  symptomIds: string[],
  categoryId: string | null = null,
): PythonEngineOutput {
  const script = [
    'import json, sys',
    'from backend.app.engine.forward_chaining import run_forward_chaining',
    'payload = json.loads(sys.argv[1])',
    'res = run_forward_chaining(payload["symptoms"], payload["category"])',
    'out = {',
    '  "status": res["status"],',
    '  "unknown_symptoms": res["unknown_symptoms"],',
    '  "matched_rules": [',
    '    {',
    '      "rule_id": r["rule_id"],',
    '      "match_type": r["match_type"],',
    '      "match_percentage": r["match_percentage"],',
    '      "matched_count": r["matched_count"],',
    '      "total_conditions": r["total_conditions"],',
    '      "derived_fact": r["derived_fact"],',
    '    }',
    '    for r in res["matched_rules"]',
    '  ],',
    '}',
    'print(json.dumps(out))',
  ].join('\n');

  const raw = execFileSync(
    'python3',
    ['-c', script, JSON.stringify({symptoms: symptomIds, category: categoryId})],
    {encoding: 'utf-8'},
  );
  return JSON.parse(raw) as PythonEngineOutput;
}

function runPythonTelemetryDiagnosis(telemetry: TelemetrySnapshot): PythonEngineOutput {
  const script = [
    'import json, sys',
    'from backend.app.engine.telemetry_mapper import diagnose_from_telemetry',
    'telemetry = json.loads(sys.argv[1])',
    'res = diagnose_from_telemetry(telemetry)',
    'out = {',
    '  "status": res["status"],',
    '  "collected_facts": res.get("collected_facts", []),',
    '  "unsupported_sensors": res.get("unsupported_sensors", []),',
    '  "matched_rules": [',
    '    {',
    '      "rule_id": r["rule_id"],',
    '      "match_type": r["match_type"],',
    '      "match_percentage": r["match_percentage"],',
    '      "matched_count": r["matched_count"],',
    '      "total_conditions": r["total_conditions"],',
    '      "derived_fact": r["derived_fact"],',
    '    }',
    '    for r in res.get("matched_rules", [])',
    '  ],',
    '}',
    'print(json.dumps(out))',
  ].join('\n');

  const raw = execFileSync('python3', ['-c', script, JSON.stringify(telemetry)], {
    encoding: 'utf-8',
  });
  return JSON.parse(raw) as PythonEngineOutput;
}

function makeBaseTelemetry(overrides: Partial<TelemetrySnapshot> = {}): TelemetrySnapshot {
  return {
    collected_at: '2026-12-11T08:00:00Z',
    agent_version: '2.0.0',
    cpu: {
      processor_name: 'Intel Core i7-12700H',
      utilization_percent: 22.0,
      frequency_mhz: 2800.0,
      temperature_celsius: 52.0,
    },
    ram: {
      total_gb: 16.0,
      used_gb: 6.4,
      available_gb: 9.6,
      utilization_percent: 40.0,
    },
    storage: {
      total_gb: 512.0,
      used_gb: 210.0,
      available_gb: 302.0,
      utilization_percent: 41.0,
    },
    gpu: {
      name: 'NVIDIA RTX',
      utilization_percent: 10.0,
      temperature_celsius: 46.0,
    },
    battery: {
      present: true,
      percent: 82.0,
      charging: true,
      health_percent: 88.0,
    },
    network: {
      connected: true,
      active_adapter: 'Wi-Fi',
      upload_kbps: 10.0,
      download_kbps: 120.0,
    },
    system: {
      os_family: 'windows',
      os_name: 'Windows 11 Pro',
      os_version: '10.0.22631',
      hostname: 'PARITY-PC',
      architecture: 'AMD64',
    },
    ...overrides,
  };
}

test('Edge TypeScript Forward Chaining matches Python engine across symptom combinations', () => {
  const cases: Array<{name: string; symptoms: string[]; category: string | null}> = [
    {name: 'full match R01', symptoms: ['G01', 'G02', 'G03'], category: 'performa'},
    {name: 'partial match thermal', symptoms: ['G06', 'G07'], category: 'suhu_daya'},
    {name: 'below 50% threshold no match', symptoms: ['G19'], category: null},
    {name: 'unknown symptoms rejected cleanly', symptoms: ['UNKNOWN_X'], category: null},
    {
      name: 'multi-category tie-break with category priority',
      symptoms: ['G02', 'G04', 'G05'],
      category: 'performa',
    },
    {
      name: 'dedup + case normalization',
      symptoms: ['g14', 'G15', 'g16', 'G14'],
      category: 'jaringan',
    },
  ];

  for (const tc of cases) {
    const tsRes = runForwardChaining(tc.symptoms, tc.category);
    const pyRes = runPythonForwardChaining(tc.symptoms, tc.category);

    assert.equal(tsRes.status, pyRes.status, `Status mismatch for ${tc.name}`);
    assert.deepEqual(
      tsRes.unknown_symptoms,
      pyRes.unknown_symptoms,
      `Unknown mismatch for ${tc.name}`,
    );
    assert.deepEqual(
      tsRes.matched_rules.map((r) => ({
        rule_id: r.rule_id,
        match_type: r.match_type,
        match_percentage: r.match_percentage,
        matched_count: r.matched_count,
        total_conditions: r.total_conditions,
        derived_fact: r.derived_fact,
      })),
      pyRes.matched_rules,
      `Matched rules mismatch for ${tc.name}`,
    );
  }
});

test('Edge TypeScript telemetry diagnosis achieves exact parity with Python telemetry mapper', () => {
  const telemetryCases: Array<{
    name: string;
    telemetry: TelemetrySnapshot;
    expectedRisk: string;
  }> = [
    {
      name: 'normal baseline telemetry without threshold breach',
      telemetry: makeBaseTelemetry(),
      expectedRisk: 'rendah',
    },
    {
      name: 'sensorless system never falsely claims healthy',
      telemetry: makeBaseTelemetry({
        cpu: {utilization_percent: null, frequency_mhz: null, temperature_celsius: null},
        ram: {utilization_percent: null},
        storage: {utilization_percent: null},
        gpu: {utilization_percent: null, temperature_celsius: null},
        battery: {present: false, percent: null, charging: null, health_percent: null},
        network: {connected: null, active_adapter: null},
      }),
      expectedRisk: 'unknown',
    },
    {
      name: 'CPU + RAM overload triggers R13',
      telemetry: makeBaseTelemetry({
        cpu: {utilization_percent: 93.0, frequency_mhz: 3100.0, temperature_celsius: 74.0},
        ram: {utilization_percent: 91.5},
      }),
      expectedRisk: 'kritis',
    },
    {
      name: 'Thermal throttling CPU + high temp triggers R15',
      telemetry: makeBaseTelemetry({
        cpu: {utilization_percent: 88.0, frequency_mhz: 950.0, temperature_celsius: 94.0},
      }),
      expectedRisk: 'kritis',
    },
    {
      name: 'Storage >= 90% + elevated RAM triggers R14 full match (kritis)',
      telemetry: makeBaseTelemetry({
        ram: {utilization_percent: 82.0},
        storage: {utilization_percent: 93.5},
      }),
      expectedRisk: 'kritis',
    },
    {
      name: 'Storage >= 90% alone triggers critical evidence without full match (tinggi)',
      telemetry: makeBaseTelemetry({
        storage: {utilization_percent: 93.5},
      }),
      expectedRisk: 'tinggi',
    },
    {
      name: 'Battery critical without charger triggers T11',
      telemetry: makeBaseTelemetry({
        battery: {present: true, percent: 9.0, charging: false, health_percent: 52.0},
      }),
      expectedRisk: 'tinggi',
    },
    {
      name: 'Network disconnected without adapter triggers T12 & T14 -> R19',
      telemetry: makeBaseTelemetry({
        network: {connected: false, active_adapter: null},
      }),
      expectedRisk: 'sedang',
    },
  ];

  for (const tc of telemetryCases) {
    const valid = validateTelemetryPayload(tc.telemetry);
    assert.equal(valid.ok, true, `Validation failed for ${tc.name}`);

    const tsReport = evaluateTelemetryDiagnosis({telemetry: tc.telemetry});
    const pyReport = runPythonTelemetryDiagnosis(tc.telemetry);

    assert.equal(tsReport.status, pyReport.status, `Telemetry status mismatch for ${tc.name}`);
    assert.deepEqual(
      tsReport.collected_facts,
      pyReport.collected_facts,
      `Facts mismatch for ${tc.name}`,
    );
    assert.deepEqual(
      tsReport.unsupported_sensors,
      pyReport.unsupported_sensors,
      `Unsupported sensors mismatch for ${tc.name}`,
    );
    assert.deepEqual(
      tsReport.matched_rules.map((r) => ({
        rule_id: r.rule_id,
        match_type: r.match_type,
        match_percentage: r.match_percentage,
        matched_count: r.matched_count,
        total_conditions: r.total_conditions,
        derived_fact: r.derived_fact,
      })),
      pyReport.matched_rules,
      `Telemetry matched_rules mismatch for ${tc.name}`,
    );
    assert.equal(tsReport.risk_level, tc.expectedRisk, `Risk level check failed for ${tc.name}`);
    assert.equal(tsReport.engine_source, 'edge_function');
    assert.ok(tsReport.recommendations.length >= 1);
  }
});

test('validateTelemetryPayload rejects corrupt, NaN, and out-of-range metrics', () => {
  assert.equal(validateTelemetryPayload(null).ok, false);
  assert.equal(validateTelemetryPayload({cpu: {}, ram: {}, storage: {}}).ok, false);

  const highCpu = makeBaseTelemetry({cpu: {utilization_percent: 150}});
  assert.equal(validateTelemetryPayload(highCpu).ok, false);

  const negRam = makeBaseTelemetry({ram: {utilization_percent: -5}});
  assert.equal(validateTelemetryPayload(negRam).ok, false);

  const nanStorage = makeBaseTelemetry({storage: {utilization_percent: Number.NaN}});
  assert.equal(validateTelemetryPayload(nanStorage).ok, false);
});
