import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  verifyDeviceCredential,
} from '../_shared/supabase.ts';
import {cleanText, readJsonBody, sanitizeTelemetrySnapshot} from '../_shared/validation.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'POST') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan POST.', corsHeaders);
  }

  let serviceClient;
  try {
    serviceClient = getServiceClient();
  } catch {
    return jsonError(500, 'Konfigurasi server heartbeat belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`agent_hb:${device.id}`, 60, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Frekuensi heartbeat terlalu tinggi.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  const body = parsedBody.ok ? parsedBody.data : {};
  const nowIso = new Date().toISOString();

  const updateFields: Record<string, unknown> = {
    is_online: true,
    device_status: 'active',
    last_seen_at: nowIso,
  };

  const agentVersion = cleanText(body.agent_version, 32, '');
  if (agentVersion) updateFields.agent_version = agentVersion;
  const processorName = cleanText(body.processor_name, 160, '');
  if (processorName) updateFields.processor_name = processorName;
  const osVersion = cleanText(body.os_version, 80, '');
  if (osVersion) updateFields.os_version = osVersion;

  const telemetrySnapshot = sanitizeTelemetrySnapshot(body.telemetry_snapshot);
  if (telemetrySnapshot) {
    updateFields.latest_telemetry = telemetrySnapshot;
    updateFields.latest_telemetry_at = nowIso;
  }

  const {error: updateErr} = await serviceClient
    .from('devices')
    .update(updateFields)
    .eq('id', device.id);

  if (updateErr) {
    return jsonError(500, 'Gagal memperbarui status heartbeat perangkat.', corsHeaders);
  }

  await serviceClient
    .from('device_credentials')
    .update({last_used_at: nowIso})
    .eq('id', device.credential_id);

  // Opportunistically expire timed-out pending jobs & mark unresponsive other devices offline
  try {
    await serviceClient.rpc('expire_stale_jobs_and_devices');
  } catch {
    // Non-fatal
  }

  await notifyGuestDeviceSessions(serviceClient, device.id, 'device_updated');

  return jsonResponse(
    {
      ok: true,
      device_id: device.id,
      claim_status: device.claim_status,
      is_online: true,
      server_time: nowIso,
      poll_interval_seconds: 2.5,
      heartbeat_interval_seconds: 20,
    },
    200,
    corsHeaders,
  );
});
