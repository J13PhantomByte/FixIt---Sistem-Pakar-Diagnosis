import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {
  getServiceClient,
  notifyGuestDeviceSessions,
  verifyDeviceCredential,
} from '../_shared/supabase.ts';
import {cleanText, isValidUuid, readJsonBody} from '../_shared/validation.ts';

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
    return jsonError(500, 'Konfigurasi server status job belum lengkap.', corsHeaders);
  }

  const device = await verifyDeviceCredential(req, serviceClient);
  if (!device) {
    return jsonError(401, 'Kredensial perangkat tidak valid, kedaluwarsa, atau telah dicabut.', corsHeaders);
  }

  const rate = checkRateLimit(`agent_upd_job:${device.id}`, 90, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak pembaruan status job.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }
  const body = parsedBody.data;

  const jobId = cleanText(body.job_id, 64, '');
  if (!isValidUuid(jobId)) {
    return jsonError(422, 'job_id wajib berupa UUID yang valid.', corsHeaders);
  }

  const nextStatus = cleanText(body.status, 32, '').toLowerCase();
  const allowedNextStatuses = new Set(['collecting', 'uploading', 'running', 'failed']);
  if (!allowedNextStatuses.has(nextStatus)) {
    return jsonError(
      422,
      'Status transisi Agent hanya mengizinkan collecting, uploading, running, atau failed.',
      corsHeaders,
    );
  }

  const {data: job, error: lookupError} = await serviceClient
    .from('diagnosis_jobs')
    .select('id, device_id, status, started_at')
    .eq('id', jobId)
    .maybeSingle();

  if (lookupError || !job) {
    return jsonError(404, 'Diagnosis job tidak ditemukan.', corsHeaders);
  }

  if (job.device_id !== device.id) {
    return jsonError(403, 'Job ini bukan milik perangkat aktif saat ini.', corsHeaders);
  }

  const allowedPrevByNext: Record<string, string[]> = {
    collecting: ['claimed', 'pending'],
    running: ['claimed', 'collecting'],
    uploading: ['claimed', 'collecting', 'running'],
    failed: ['claimed', 'collecting', 'uploading', 'running'],
  };
  const allowedPrev = allowedPrevByNext[nextStatus] ?? [];
  if (!allowedPrev.includes(job.status)) {
    return jsonError(
      409,
      `Transisi status tidak diizinkan dari '${job.status}' ke '${nextStatus}'.`,
      corsHeaders,
    );
  }

  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: nextStatus,
    updated_at: nowIso,
  };

  if (nextStatus === 'collecting' || nextStatus === 'running') {
    patch.started_at = job.started_at ?? nowIso;
  } else if (nextStatus === 'failed') {
    patch.completed_at = nowIso;
    patch.error_code = cleanText(body.error_code, 64, 'AGENT_EXECUTION_FAILED');
    patch.error_message = cleanText(
      body.error_message,
      500,
      'Eksekusi diagnosis pada perangkat gagal diselesaikan.',
    );
  }

  const {data: updatedRows, error: updateError} = await serviceClient
    .from('diagnosis_jobs')
    .update(patch)
    .eq('id', jobId)
    .eq('device_id', device.id)
    .in('status', allowedPrev)
    .select('id, status, started_at, completed_at, error_code, error_message')
    .single();

  if (updateError || !updatedRows) {
    return jsonError(409, 'Status job berubah secara bersamaan sebelum diperbarui.', corsHeaders);
  }

  await serviceClient
    .from('devices')
    .update({is_online: true, device_status: 'active', last_seen_at: nowIso})
    .eq('id', device.id);

  await notifyGuestDeviceSessions(serviceClient, device.id, 'job_updated');

  return jsonResponse({ok: true, job: updatedRows}, 200, corsHeaders);
});
