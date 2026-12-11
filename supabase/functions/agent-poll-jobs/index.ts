import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  verifyDeviceCredential,
} from '../_shared/supabase.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST' && req.method !== 'GET') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST atau GET.', corsHeaders);
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server antrean job belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`agent_poll:${device.id}`, 120, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Frekuensi polling job melebihi batas aman.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const nowIso = new Date().toISOString();
  await serviceClient
    .from('devices')
    .update({
      is_online: true,
      device_status: 'active',
      last_seen_at: nowIso,
    })
    .eq('id', device.id);

  // Atomically claim the next pending diagnosis job via PostgreSQL FOR UPDATE SKIP LOCKED
  const {data: claimedJobs, error: rpcError} = await serviceClient.rpc(
    'claim_next_diagnosis_job',
    {p_device_id: device.id},
  );

  if (rpcError) {
    return jsonError(500, 'Gagal memeriksa antrean pekerjaan diagnosis cloud.', corsHeaders);
  }

  const claimedList = Array.isArray(claimedJobs) ? claimedJobs : [];
  const job = claimedList.length > 0 ? claimedList[0] : null;
  if (job) {
    await notifyGuestDeviceSessions(serviceClient, device.id, 'job_claimed');
  }

  return jsonResponse(
    {
      job,
      server_time: nowIso,
      poll_interval_seconds: 2.5,
    },
    200,
    corsHeaders,
  );
});
