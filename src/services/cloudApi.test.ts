import assert from 'node:assert/strict';
import test from 'node:test';
import {ApiError} from './api.ts';
import {
  createCloudPairingCode,
  disconnectCloudDevice,
  fetchCloudDevices,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  fetchCloudSyncStatus,
  loginCloudUser,
  registerCloudUser,
} from './cloudApi.ts';
import {subscribeCloudUpdates} from './realtimeClient.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
}

test('cloudApi registers, logs in, generates pairing code, lists devices & synced diagnoses', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{url: string; method: string; auth?: string}> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({url, method, auth: headers.Authorization});

    if (url.endsWith('/v1/auth/register')) {
      return jsonResponse(
        {
          user: {
            id: 'usr-1',
            email: 'tech@fixit.local',
            display_name: 'Teknisi',
            role: 'user',
            created_at: '2026-12-10T08:00:00Z',
          },
          access_token: 'fxt_usr_tok123',
          expires_at: '2026-12-17T08:00:00Z',
        },
        201,
      );
    }

    if (url.endsWith('/v1/auth/login')) {
      return jsonResponse({
        user: {
          id: 'usr-1',
          email: 'tech@fixit.local',
          display_name: 'Teknisi',
          role: 'user',
          created_at: '2026-12-10T08:00:00Z',
        },
        access_token: 'fxt_usr_tok123',
        expires_at: '2026-12-17T08:00:00Z',
      });
    }

    if (url.endsWith('/v1/devices/pairing-code')) {
      if (headers.Authorization !== 'Bearer fxt_usr_tok123') {
        return jsonResponse({detail: 'Unauthorized'}, 401);
      }
      return jsonResponse({
        pairing_code: 'AB12CD34',
        expires_at: '2026-12-10T08:10:00Z',
        expires_in_seconds: 600,
        device_label: 'Laptop Kerja',
      });
    }

    if (url.endsWith('/v1/devices')) {
      return jsonResponse({
        devices: [
          {
            id: 'dev-1',
            user_id: 'usr-1',
            device_name: 'Laptop Kerja',
            os_family: 'windows',
            os_name: 'Windows 11',
            os_version: '10.0.22631',
            architecture: 'AMD64',
            hostname: 'FIXIT-PC',
            agent_version: '1.1.0',
            status: 'active',
            paired_at: '2026-12-10T08:01:00Z',
            last_seen_at: '2026-12-10T08:02:00Z',
            last_sync_at: '2026-12-10T08:02:00Z',
            revoked_at: null,
            diagnoses_count: 1,
          },
        ],
      });
    }

    if (url.endsWith('/v1/sync/status')) {
      return jsonResponse({
        total_devices: 1,
        active_devices: 1,
        total_synced_diagnoses: 1,
        last_synced_at: '2026-12-10T08:02:00Z',
        devices: [],
      });
    }

    if (url.includes('/v1/diagnoses?')) {
      return jsonResponse({
        items: [
          {
            id: 'diag-1',
            device_id: 'dev-1',
            device_name: 'Laptop Kerja',
            device_os_name: 'Windows 11',
            hostname: 'FIXIT-PC',
            category_id: null,
            source_type: 'local_agent',
            status: 'full_match',
            agent_version: '1.1.0',
            knowledge_base_version: '2026.12.1',
            symptom_count: 2,
            selected_symptoms: [],
            matched_rule_count: 1,
            matched_rule_ids: ['R01'],
            top_conclusion: 'Kinerja Melambat Akibat Memori Penuh',
            highest_match_pct: 100,
            summary_message: 'Ditemukan 1 aturan penuh.',
            diagnosed_at: '2026-12-10T08:02:00Z',
            synced_at: '2026-12-10T08:02:01Z',
            created_at: '2026-12-10T08:02:00Z',
          },
        ],
      });
    }

    if (url.endsWith('/v1/diagnoses/diag-1')) {
      return jsonResponse({
        id: 'diag-1',
        diagnosis_id: 'diag-1',
        device_id: 'dev-1',
        device_name: 'Laptop Kerja',
        device_os_name: 'Windows 11',
        hostname: 'FIXIT-PC',
        category_id: null,
        source_type: 'local_agent',
        status: 'full_match',
        agent_version: '1.1.0',
        knowledge_base_version: '2026.12.1',
        symptom_count: 2,
        selected_symptoms: [{id: 'G02', label: 'Penggunaan RAM tinggi'}],
        unknown_symptoms: [],
        collected_facts: ['G02'],
        evidence: [],
        unsupported_sensors: [],
        telemetry_snapshot: null,
        matched_rules: [{rule_id: 'R01', title: 'RAM Penuh', match_percentage: 100}],
        matched_rule_count: 1,
        matched_rule_ids: ['R01'],
        top_conclusion: 'RAM Penuh',
        highest_match_pct: 100,
        inference_trace: ['Langkah 1'],
        formula_explanation: 'Forward Chaining',
        summary_message: 'Selesai',
        diagnosed_at: '2026-12-10T08:02:00Z',
        synced_at: '2026-12-10T08:02:01Z',
        created_at: '2026-12-10T08:02:00Z',
      });
    }

    if (url.endsWith('/v1/devices/disconnect')) {
      return jsonResponse({disconnected: true, device_id: 'dev-1'});
    }

    return jsonResponse({detail: 'Not found'}, 404);
  }) as typeof fetch;

  try {
    const reg = await registerCloudUser({
      email: 'tech@fixit.local',
      password: 'PasswordKuat123',
      displayName: 'Teknisi',
    });
    assert.equal(reg.access_token, 'fxt_usr_tok123');

    const login = await loginCloudUser({email: 'tech@fixit.local', password: 'PasswordKuat123'});
    assert.equal(login.user.email, 'tech@fixit.local');

    await assert.rejects(
      () => createCloudPairingCode('bad-token', 'PC'),
      (err: unknown) => err instanceof ApiError && err.status === 401,
    );

    const code = await createCloudPairingCode(login.access_token, 'Laptop Kerja');
    assert.equal(code.pairing_code, 'AB12CD34');

    const devices = await fetchCloudDevices(login.access_token);
    assert.equal(devices.length, 1);

    const syncStatus = await fetchCloudSyncStatus(login.access_token);
    assert.equal(syncStatus.total_synced_diagnoses, 1);

    const list = await fetchCloudDiagnoses(login.access_token, {deviceId: 'dev-1'});
    assert.equal(list.length, 1);
    assert.equal(list[0].knowledge_base_version, '2026.12.1');

    const detail = await fetchCloudDiagnosisDetail(login.access_token, 'diag-1');
    assert.equal(detail.matched_rules.length, 1);

    const disc = await disconnectCloudDevice(login.access_token, 'dev-1');
    assert.equal(disc.disconnected, true);
    assert.ok(calls.some((c) => c.url.endsWith('/v1/devices/disconnect')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('subscribeCloudUpdates falls back to polling when Supabase env is omitted', async () => {
  const originalWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let timerTriggered = 0;

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    },
  });

  try {
    let modeReported = '';
    const unsub = subscribeCloudUpdates({
      enabled: true,
      pollIntervalMs: 20,
      supabaseUrl: '',
      supabaseAnonKey: '',
      onModeChange: (mode) => {
        modeReported = mode;
      },
      onUpdate: () => {
        timerTriggered += 1;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 65));
    unsub();
    assert.equal(modeReported, 'polling');
    assert.ok(timerTriggered >= 1);
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as {window?: unknown}).window;
    }
  }
});
