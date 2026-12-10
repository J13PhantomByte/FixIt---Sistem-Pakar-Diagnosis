import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';
import {checkRateLimit} from '../_shared/rateLimit.ts';
import {getServiceClient, verifyUserJwt} from '../_shared/supabase.ts';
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
    return jsonError(500, 'Konfigurasi server pembatalan job belum lengkap.', corsHeaders);
  }

  const user = await verifyUserJwt(req, serviceClient);
  if (!user) {
    return jsonError(401, 'Autentikasi akun Supabase diperlukan untuk membatalkan diagnosis.', corsHeaders);
  }

  const rate = checkRateLimit(`cancel_job:${user.id}`, 30, 60_000);
  if (rate.limited) {
    return jsonResponse(
      {detail: 'Terlalu banyak permintaan pembatalan.'},
      429,
      {...corsHeaders, 'Retry-After': String(rate.retryAfterSeconds)},
    );
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.detail, corsHeaders);
  }

  const jobId = cleanText(parsedBody.data.job_id, 64, '');
  if (!isValidUuid(jobId)) {
    return jsonError(422, 'job_id wajib berupa UUID yang valid.', corsHeaders);
  }

  const {data: job, error: lookupErr} = await serviceClient
    .from('diagnosis_jobs')
    .select('id, user_id, status')
    .eq('id', jobId)
    .eq('user_id', user.id)
    .maybeSingle();

  if (lookupErr || !job) {
    return jsonError(404, 'Diagnosis job tidak ditemukan atau tidak dimiliki akun ini.', corsHeaders);
  }

  if (job.status !== 'pending' && job.status !== 'claimed') {
    return jsonError(
      409,
      `Job dengan status '${job.status}' tidak dapat dibatalkan.`,
      corsHeaders,
    );
  }

  const nowIso = new Date().toISOString();
  const {data: updated, error: updErr} = await serviceClient
    .from('diagnosis_jobs')
    .update({
      status: 'cancelled',
      completed_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', jobId)
    .eq('user_id', user.id)
    .in('status', ['pending', 'claimed'])
    .select('id, status, completed_at')
    .maybeSingle();

  if (updErr || !updated) {
    return jsonError(409, 'Job sudah diproses Agent dan tidak lagi dapat dibatalkan.', corsHeaders);
  }

  return jsonResponse({cancelled: true, job: updated}, 200, corsHeaders);
});
