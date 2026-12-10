import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {getServiceClient, verifyDeviceToken, verifyUserJwt} from '../_shared/supabase.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'GET') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan GET.', corsHeaders);
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server sinkronisasi belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceToken(req, serviceClient);
  if (device) {
    const {count} = await serviceClient
      .from('diagnoses')
      .select('id', {count: 'exact', head: true})
      .eq('device_id', device.id);

    await serviceClient
      .from('devices')
      .update({last_seen_at: new Date().toISOString()})
      .eq('id', device.id);

    return jsonResponse(
      {
        scope: 'device',
        device: {
          id: device.id,
          device_name: device.device_name,
          operating_system: device.operating_system,
          os_family: device.os_family,
          hostname: device.hostname,
          agent_version: device.agent_version,
          device_status: device.device_status,
          last_seen_at: device.last_seen_at,
          last_sync_at: device.last_sync_at,
        },
        total_synced_diagnoses: count ?? 0,
        last_synced_at: device.last_sync_at,
      },
      200,
      corsHeaders,
    );
  }

  const user = await verifyUserJwt(req, serviceClient);
  if (!user) {
    return jsonError(401, 'Autentikasi akun atau perangkat diperlukan.', corsHeaders);
  }

  const [{data: devices}, {count: diagCount}] = await Promise.all([
    serviceClient
      .from('devices')
      .select(
        'id, user_id, device_name, operating_system, os_family, os_version, architecture, hostname, agent_version, device_status, last_seen_at, last_sync_at, revoked_at, created_at',
      )
      .eq('user_id', user.id)
      .order('created_at', {ascending: false}),
    serviceClient
      .from('diagnoses')
      .select('id', {count: 'exact', head: true})
      .eq('user_id', user.id),
  ]);

  const deviceList = devices ?? [];
  const activeDevices = deviceList.filter((item) => item.device_status === 'active').length;
  const lastSyncedAt =
    deviceList
      .map((item) => item.last_sync_at)
      .filter((ts): ts is string => typeof ts === 'string' && ts.length > 0)
      .sort()
      .at(-1) ?? null;

  return jsonResponse(
    {
      scope: 'user',
      total_devices: deviceList.length,
      active_devices: activeDevices,
      total_synced_diagnoses: diagCount ?? 0,
      last_synced_at: lastSyncedAt,
      devices: deviceList,
    },
    200,
    corsHeaders,
  );
});
