import type {
  CloudAuthResponse,
  CloudDevice,
  CloudDiagnosisDetail,
  CloudDiagnosisSummary,
  CloudPairingCodeResponse,
  CloudSyncStatusResponse,
  CloudUser,
} from '../types/fixit';
import {ApiError} from './api';

const API_BASE = (import.meta.env?.VITE_API_BASE_URL || '/api').replace(/\/$/, '');

async function requestCloudJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST';
    token?: string | null;
    body?: unknown;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError(
      'Tidak dapat menghubungi server cloud FixIt. Periksa koneksi internet Anda.',
      0,
    );
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail =
      data &&
      typeof data === 'object' &&
      'detail' in data &&
      typeof (data as {detail: unknown}).detail === 'string'
        ? (data as {detail: string}).detail
        : `Permintaan gagal dengan kode HTTP ${response.status}.`;
    throw new ApiError(detail, response.status);
  }

  return data as T;
}

export function registerCloudUser(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<CloudAuthResponse> {
  return requestCloudJson<CloudAuthResponse>('/v1/auth/register', {
    method: 'POST',
    body: {
      email: params.email.trim(),
      password: params.password,
      display_name: params.displayName.trim(),
    },
  });
}

export function loginCloudUser(params: {
  email: string;
  password: string;
}): Promise<CloudAuthResponse> {
  return requestCloudJson<CloudAuthResponse>('/v1/auth/login', {
    method: 'POST',
    body: {
      email: params.email.trim(),
      password: params.password,
    },
  });
}

export function logoutCloudUser(accessToken: string): Promise<{logged_out: boolean}> {
  return requestCloudJson<{logged_out: boolean}>('/v1/auth/logout', {
    method: 'POST',
    token: accessToken,
    body: {},
  });
}

export async function fetchCurrentCloudUser(accessToken: string): Promise<CloudUser> {
  const res = await requestCloudJson<{user: CloudUser}>('/v1/auth/me', {
    token: accessToken,
  });
  return res.user;
}

export function createCloudPairingCode(
  accessToken: string,
  deviceLabel?: string,
): Promise<CloudPairingCodeResponse> {
  return requestCloudJson<CloudPairingCodeResponse>('/v1/devices/pairing-code', {
    method: 'POST',
    token: accessToken,
    body: {device_label: deviceLabel?.trim() || null},
  });
}

export async function fetchCloudDevices(accessToken: string): Promise<CloudDevice[]> {
  const res = await requestCloudJson<{devices: CloudDevice[]}>('/v1/devices', {
    token: accessToken,
  });
  return res.devices;
}

export function disconnectCloudDevice(
  accessToken: string,
  deviceId: string,
): Promise<{disconnected: boolean; device_id: string}> {
  return requestCloudJson<{disconnected: boolean; device_id: string}>('/v1/devices/disconnect', {
    method: 'POST',
    token: accessToken,
    body: {device_id: deviceId},
  });
}

export function fetchCloudSyncStatus(accessToken: string): Promise<CloudSyncStatusResponse> {
  return requestCloudJson<CloudSyncStatusResponse>('/v1/sync/status', {
    token: accessToken,
  });
}

export async function fetchCloudDiagnoses(
  accessToken: string,
  options: {deviceId?: string; limit?: number} = {},
): Promise<CloudDiagnosisSummary[]> {
  const params = new URLSearchParams();
  if (options.deviceId) params.set('device_id', options.deviceId);
  params.set('limit', String(options.limit ?? 30));
  const res = await requestCloudJson<{items: CloudDiagnosisSummary[]}>(
    `/v1/diagnoses?${params.toString()}`,
    {
      token: accessToken,
    },
  );
  return res.items;
}

export function fetchCloudDiagnosisDetail(
  accessToken: string,
  diagnosisId: string,
): Promise<CloudDiagnosisDetail> {
  return requestCloudJson<CloudDiagnosisDetail>(
    `/v1/diagnoses/${encodeURIComponent(diagnosisId)}`,
    {
      token: accessToken,
    },
  );
}
