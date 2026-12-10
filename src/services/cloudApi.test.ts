import type {SupabaseClient} from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {getEdgeFunctionsBaseUrl, getSupabaseConfig} from '../lib/supabase.ts';
import {ApiError} from './api.ts';
import {
  requestPasswordResetEmail,
  signInWithSupabase,
  signUpWithSupabase,
  updateUserDisplayName,
} from './authService.ts';
import {
  cancelCloudDiagnosisJob,
  createCloudDiagnosisJob,
  createCloudPairingCode,
  deleteCloudDiagnosis,
  disconnectCloudDevice,
  fetchCloudDevices,
  fetchCloudDiagnoses,
  fetchCloudDiagnosisDetail,
  fetchCloudDiagnosisJobs,
  fetchCloudSyncStatus,
  isDeviceOnline,
  saveWebDiagnosisToSupabase,
} from './cloudApi.ts';
import {subscribeCloudUpdates} from './realtimeClient.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
}

function createMockSupabaseClient(options?: {
  requireConfirmationOnSignUp?: boolean;
  unauthenticated?: boolean;
}) {
  const insertedCalls: Array<{table: string; payload: unknown}> = [];
  const deletedCalls: Array<{table: string; id: string}> = [];

  const freshSeen = new Date().toISOString();
  const sampleDevice = {
    id: 'dev-1',
    user_id: 'usr-1',
    device_name: 'Laptop Kerja',
    operating_system: 'Windows 11',
    os_family: 'windows',
    os_version: '10.0.22631',
    architecture: 'AMD64',
    hostname: 'FIXIT-PC',
    processor_name: 'Intel Core i7-12700H',
    agent_version: '2.0.0',
    device_status: 'active',
    is_online: true,
    heartbeat_timeout_seconds: 60,
    paired_at: '2026-12-10T08:01:00Z',
    last_seen_at: freshSeen,
    last_sync_at: freshSeen,
    revoked_at: null,
    created_at: '2026-12-10T08:01:00Z',
  };

  const sampleJob = {
    id: 'job-1',
    user_id: 'usr-1',
    device_id: 'dev-1',
    category_id: 'performa',
    requested_symptoms: ['G01', 'G02'],
    status: 'pending',
    requested_at: freshSeen,
    claimed_at: null,
    started_at: null,
    completed_at: null,
    expires_at: '2026-12-10T09:10:00Z',
    result_id: null,
    error_code: null,
    error_message: null,
    created_at: freshSeen,
    updated_at: freshSeen,
  };

  const sampleDiagnosis = {
    id: '11111111-1111-4111-8111-111111111111',
    device_id: 'dev-1',
    category_id: null,
    source_type: 'local_agent',
    diagnosis_status: 'full_match',
    diagnosis_summary: 'Ditemukan 1 aturan penuh.',
    confidence_score: 100,
    top_conclusion: 'Kinerja Melambat Akibat Memori Penuh',
    agent_version: '2.0.0',
    knowledge_base_version: '2026.12.1',
    collected_facts: ['G02'],
    evidence: [],
    unsupported_sensors: [],
    telemetry_snapshot: null,
    inference_trace: ['Langkah 1'],
    diagnosed_at: '2026-12-10T08:02:00Z',
    synced_at: '2026-12-10T08:02:01Z',
    created_at: '2026-12-10T08:02:00Z',
    devices: {
      device_name: 'Laptop Kerja',
      operating_system: 'Windows 11',
      hostname: 'FIXIT-PC',
    },
    diagnosis_symptoms: [
      {
        symptom_code: 'G02',
        symptom_name: 'Penggunaan RAM tinggi',
        description: null,
        is_unknown: false,
      },
    ],
    diagnosis_results: [
      {
        rule_code: 'R01',
        title: 'RAM Penuh',
        category_id: 'performa',
        category_name: 'Performa & Memori',
        suspected_cause: 'RAM penuh',
        recommendation: 'Tutup aplikasi berat',
        solutions: ['Tutup aplikasi berat'],
        priority: 'tinggi',
        match_type: 'full',
        match_label: 'Terpenuhi Penuh',
        match_percentage: 100,
        matched_count: 3,
        total_conditions: 3,
        matched_symptoms: [],
        missing_symptoms: [],
        reason: 'Semua syarat cocok',
        derived_fact: 'F_RAM_BOTTLENECK',
        rank_order: 0,
      },
    ],
  };

  const makeBuilder = (table: string) => {
    const state: {eqId?: string; isCount?: boolean; singleAfterInsert?: boolean} = {};
    const builder: Record<string, unknown> = {
      select(_cols?: string, opts?: {count?: string; head?: boolean}) {
        if (opts?.count === 'exact' && opts?.head) {
          state.isCount = true;
        }
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      not() {
        return builder;
      },
      eq(col: string, val: string) {
        if (col === 'id') state.eqId = val;
        return builder;
      },
      single() {
        if (table === 'diagnosis_jobs') {
          return Promise.resolve({data: sampleJob, error: null});
        }
        return Promise.resolve({data: null, error: null});
      },
      maybeSingle() {
        if (table === 'profiles') {
          return Promise.resolve({data: {display_name: 'Teknisi FixIt'}, error: null});
        }
        if (table === 'diagnoses') {
          return Promise.resolve({data: sampleDiagnosis, error: null});
        }
        return Promise.resolve({data: null, error: null});
      },
      insert(payload: unknown) {
        insertedCalls.push({table, payload});
        if (table === 'diagnosis_jobs') {
          state.singleAfterInsert = true;
          return builder;
        }
        return Promise.resolve({error: null});
      },
      update() {
        return {
          eq() {
            return Promise.resolve({error: null});
          },
        };
      },
      delete() {
        return {
          eq(_col: string, val: string) {
            deletedCalls.push({table, id: val});
            return Promise.resolve({error: null});
          },
        };
      },
      then(resolve: (val: unknown) => unknown) {
        if (table === 'devices') {
          return Promise.resolve({data: [sampleDevice], error: null}).then(resolve);
        }
        if (table === 'diagnosis_jobs') {
          return Promise.resolve({data: [sampleJob], error: null}).then(resolve);
        }
        if (table === 'diagnoses') {
          if (state.isCount) {
            return Promise.resolve({count: 1, error: null}).then(resolve);
          }
          return Promise.resolve({data: [sampleDiagnosis], error: null}).then(resolve);
        }
        return Promise.resolve({data: [], error: null}).then(resolve);
      },
    };
    return builder;
  };

  const mockUser = {
    id: 'usr-1',
    email: 'tech@fixit.local',
    role: 'authenticated',
    created_at: '2026-12-10T08:00:00Z',
    user_metadata: {display_name: 'Teknisi FixIt'},
  };

  const client = {
    auth: {
      async signUp() {
        return {
          data: {
            user: mockUser,
            session: options?.requireConfirmationOnSignUp
              ? null
              : {access_token: 'sb_jwt_123', expires_at: 1900000000},
          },
          error: null,
        };
      },
      async signInWithPassword() {
        return {
          data: {
            user: mockUser,
            session: {access_token: 'sb_jwt_123', expires_at: 1900000000},
          },
          error: null,
        };
      },
      async getSession() {
        if (options?.unauthenticated) {
          return {data: {session: null}, error: null};
        }
        return {
          data: {session: {access_token: 'sb_jwt_123', user: mockUser}},
          error: null,
        };
      },
      async resetPasswordForEmail() {
        return {data: {}, error: null};
      },
      async updateUser() {
        return {data: {user: mockUser}, error: null};
      },
      async signOut() {
        return {error: null};
      },
    },
    from(table: string) {
      return makeBuilder(table);
    },
  } as unknown as SupabaseClient;

  return {client, insertedCalls, deletedCalls};
}

test('supabase config enforces HTTPS URLs only and rejects http or invalid URLs', () => {
  const prevUrl = process.env.VITE_SUPABASE_URL;
  const prevKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;

  try {
    process.env.VITE_SUPABASE_URL = 'http://insecure.supabase.co';
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_demo';
    assert.equal(getSupabaseConfig().url, '');
    assert.equal(getEdgeFunctionsBaseUrl('http://insecure.supabase.co'), '');

    process.env.VITE_SUPABASE_URL = 'https://demo.supabase.co/';
    assert.equal(getSupabaseConfig().url, 'https://demo.supabase.co');
    assert.equal(
      getEdgeFunctionsBaseUrl('https://demo.supabase.co/'),
      'https://demo.supabase.co/functions/v1',
    );
  } finally {
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    else process.env.VITE_SUPABASE_PUBLISHABLE_KEY = prevKey;
  }
});

test('isDeviceOnline evaluates status, is_online flag, and heartbeat timeout window accurately', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  assert.equal(
    isDeviceOnline(
      {
        status: 'active',
        is_online: true,
        last_seen_at: '2026-12-10T09:59:20Z',
        heartbeat_timeout_seconds: 60,
      },
      now,
    ),
    true,
  );
  assert.equal(
    isDeviceOnline(
      {
        status: 'active',
        is_online: true,
        last_seen_at: '2026-12-10T09:58:00Z',
        heartbeat_timeout_seconds: 60,
      },
      now,
    ),
    false,
  );
  assert.equal(
    isDeviceOnline(
      {
        status: 'offline',
        is_online: false,
        last_seen_at: '2026-12-10T09:59:55Z',
        heartbeat_timeout_seconds: 60,
      },
      now,
    ),
    false,
  );
  assert.equal(
    isDeviceOnline(
      {
        status: 'revoked',
        is_online: true,
        last_seen_at: '2026-12-10T09:59:55Z',
        heartbeat_timeout_seconds: 60,
      },
      now,
    ),
    false,
  );
});

test('authService handles Supabase signup confirmation, login, password reset & display name update', async () => {
  const prevUrl = process.env.VITE_SUPABASE_URL;
  const prevKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  process.env.VITE_SUPABASE_URL = 'https://demo.supabase.co';
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_demo';

  try {
    const confirmMock = createMockSupabaseClient({requireConfirmationOnSignUp: true});
    const signUpRes = await signUpWithSupabase(
      {email: 'tech@fixit.local', password: 'PasswordKuat123', displayName: 'Teknisi'},
      confirmMock.client,
    );
    assert.equal(signUpRes.requiresEmailConfirmation, true);
    assert.equal(signUpRes.access_token, null);

    const loginMock = createMockSupabaseClient();
    const loginRes = await signInWithSupabase(
      {email: 'tech@fixit.local', password: 'PasswordKuat123'},
      loginMock.client,
    );
    assert.equal(loginRes.user?.email, 'tech@fixit.local');
    assert.equal(loginRes.access_token, 'sb_jwt_123');

    const resetMsg = await requestPasswordResetEmail('tech@fixit.local', loginMock.client);
    assert.ok(resetMsg.includes('tautan'));

    const updated = await updateUserDisplayName('usr-1', 'Teknisi Utama', loginMock.client);
    assert.equal(updated.email, 'tech@fixit.local');
  } finally {
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    else process.env.VITE_SUPABASE_PUBLISHABLE_KEY = prevKey;
  }
});

test('cloudApi uses Supabase RLS & new Edge Functions for pairing, jobs, diagnoses & disconnect', async () => {
  const prevUrl = process.env.VITE_SUPABASE_URL;
  const prevKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  process.env.VITE_SUPABASE_URL = 'https://demo.supabase.co';
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_demo';

  const originalFetch = globalThis.fetch;
  const edgeCalls: Array<{url: string; auth?: string; body?: string}> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    edgeCalls.push({
      url,
      auth: headers.Authorization,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });

    if (url === 'https://demo.supabase.co/functions/v1/create-device-pairing') {
      if (headers.Authorization !== 'Bearer sb_jwt_123') {
        return jsonResponse({detail: 'Unauthorized'}, 401);
      }
      return jsonResponse({
        pairing_code: 'AB12CD34',
        expires_at: '2026-12-10T08:10:00Z',
        expires_in_seconds: 600,
        device_label: 'Laptop Kerja',
      });
    }

    if (url === 'https://demo.supabase.co/functions/v1/cancel-diagnosis-job') {
      return jsonResponse({
        cancelled: true,
        job: {id: 'job-1', status: 'cancelled', completed_at: '2026-12-10T08:05:00Z'},
      });
    }

    if (url === 'https://demo.supabase.co/functions/v1/agent-disconnect') {
      return jsonResponse({disconnected: true, revoked: true, device_id: 'dev-1'});
    }

    return jsonResponse({detail: 'Not found'}, 404);
  }) as typeof fetch;

  const {client, insertedCalls, deletedCalls} = createMockSupabaseClient();

  try {
    await assert.rejects(
      () => createCloudPairingCode('bad-token', 'PC', client),
      (err: unknown) => err instanceof ApiError && err.status === 401,
    );

    const code = await createCloudPairingCode('sb_jwt_123', 'Laptop Kerja', client);
    assert.equal(code.pairing_code, 'AB12CD34');

    const devices = await fetchCloudDevices('sb_jwt_123', client);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].device_name, 'Laptop Kerja');
    assert.equal(devices[0].effective_online, true);
    assert.equal(devices[0].processor_name, 'Intel Core i7-12700H');

    const syncStatus = await fetchCloudSyncStatus('sb_jwt_123', client);
    assert.equal(syncStatus.total_synced_diagnoses, 1);
    assert.equal(syncStatus.online_devices, 1);

    const createdJob = await createCloudDiagnosisJob(
      {deviceId: 'dev-1', categoryId: 'performa', symptomIds: ['g01', 'G02', 'INVALID']},
      client,
    );
    assert.equal(createdJob.id, 'job-1');
    const jobInsert = insertedCalls.find((c) => c.table === 'diagnosis_jobs');
    assert.ok(jobInsert);
    assert.deepEqual((jobInsert.payload as {requested_symptoms: string[]}).requested_symptoms, [
      'G01',
      'G02',
    ]);

    const jobList = await fetchCloudDiagnosisJobs({deviceId: 'dev-1'}, client);
    assert.equal(jobList.length, 1);

    const cancelRes = await cancelCloudDiagnosisJob('sb_jwt_123', 'job-1', client);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.job.status, 'cancelled');

    const list = await fetchCloudDiagnoses('sb_jwt_123', {deviceId: 'dev-1'}, client);
    assert.equal(list.length, 1);
    assert.equal(list[0].knowledge_base_version, '2026.12.1');

    const detail = await fetchCloudDiagnosisDetail(
      'sb_jwt_123',
      '11111111-1111-4111-8111-111111111111',
      client,
    );
    assert.equal(detail.matched_rules[0]?.rule_id, 'R01');

    const saved = await saveWebDiagnosisToSupabase(
      {
        result: {
          history_id: null,
          created_at: '2026-12-10T08:05:00Z',
          status: 'full_match',
          category_id: 'performa',
          selected_symptoms: [{id: 'G02', label: 'RAM tinggi'}],
          unknown_symptoms: [],
          matched_rules: detail.matched_rules,
          inference_trace: ['Langkah 1'],
          formula_explanation: 'Forward Chaining',
          summary_message: 'Selesai',
        },
      },
      client,
    );
    assert.ok(saved?.id);
    const diagInsert = insertedCalls.find((item) => item.table === 'diagnoses');
    assert.ok(diagInsert);
    assert.equal((diagInsert.payload as {source_type: string}).source_type, 'manual');
    const resultInsert = insertedCalls.find((item) => item.table === 'diagnosis_results');
    assert.ok(resultInsert);
    assert.equal((resultInsert.payload as Array<{rule_code: string}>)[0].rule_code, 'R01');

    await deleteCloudDiagnosis('diag-to-delete', client);
    assert.deepEqual(deletedCalls[0], {table: 'diagnoses', id: 'diag-to-delete'});

    const disc = await disconnectCloudDevice('sb_jwt_123', 'dev-1', client);
    assert.equal(disc.disconnected, true);
    assert.equal(disc.revoked, true);
    assert.ok(edgeCalls.some((c) => c.url.endsWith('/functions/v1/agent-disconnect')));
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    else process.env.VITE_SUPABASE_PUBLISHABLE_KEY = prevKey;
  }
});

test('subscribeCloudUpdates subscribes to diagnosis_jobs, diagnoses, and devices Realtime tables with polling fallback', async () => {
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
    const unsubPolling = subscribeCloudUpdates({
      enabled: true,
      pollIntervalMs: 20,
      supabaseClient: null,
      onModeChange: (mode) => {
        modeReported = mode;
      },
      onUpdate: () => {
        timerTriggered += 1;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 65));
    unsubPolling();
    assert.equal(modeReported, 'polling');
    assert.ok(timerTriggered >= 1);

    let realtimeMode = '';
    let realtimeUpdates = 0;
    const subscribedTables: string[] = [];
    const callbacks: Array<() => void> = [];
    const mockRealtimeClient = {
      channel() {
        const ch = {
          on(_type: string, filter: {table?: string}, cb: () => void) {
            if (filter?.table) subscribedTables.push(filter.table);
            callbacks.push(cb);
            return ch;
          },
          subscribe(statusCb: (status: string) => void) {
            statusCb('SUBSCRIBED');
            return ch;
          },
        };
        return ch;
      },
      async removeChannel() {
        return 'ok';
      },
    } as unknown as SupabaseClient;

    const unsubRealtime = subscribeCloudUpdates({
      enabled: true,
      supabaseClient: mockRealtimeClient,
      onModeChange: (mode) => {
        realtimeMode = mode;
      },
      onUpdate: () => {
        realtimeUpdates += 1;
      },
    });
    assert.equal(realtimeMode, 'supabase_realtime');
    assert.deepEqual(subscribedTables, ['diagnosis_jobs', 'diagnoses', 'devices']);
    callbacks.forEach((cb) => cb());
    assert.equal(realtimeUpdates, 3);
    unsubRealtime();
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as {window?: unknown}).window;
    }
  }
});
