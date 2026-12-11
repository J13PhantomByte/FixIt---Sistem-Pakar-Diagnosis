# Panduan Pengaturan Supabase Cloud — FixIt

Dokumen ini memandu penerapan skema PostgreSQL, Row Level Security (RLS), secrets, Authentication, Realtime, dan seluruh **15 Edge Functions** untuk **FixIt Zero-Config Cloud Diagnostic Platform**.

---

## 1. Prasyarat

- Project Supabase aktif (`https://uzhgqasjjncnyqxypdvt.supabase.co`).
- [Supabase CLI](https://supabase.com/docs/guides/cli) terpasang secara lokal (`supabase --version`).

---

## 2. Terapkan Migrasi Skema Database & RLS

Terdapat tiga berkas migrasi aditif berurutan (tanpa *drop/reset* tabel lama):
1. `supabase/migrations/202612100001_initial_fixit_schema.sql` — Skema inti `profiles`, `devices`, `device_pairings`, `diagnoses`, `diagnosis_symptoms`, `diagnosis_results`, RLS per akun, trigger `on_auth_user_created`, dan Realtime awal.
2. `supabase/migrations/202612100002_cloud_jobs_and_credentials.sql` — Kolom heartbeat/presence pada `public.devices`, tabel terisolasi `public.device_credentials`, tabel antrean `public.diagnosis_jobs`, kolom unik `diagnoses.job_id`, RPC `claim_next_diagnosis_job` & `expire_stale_jobs_and_devices()`, serta publikasi Realtime `diagnosis_jobs`.
3. `supabase/migrations/202612100003_zero_config_anonymous_devices.sql` — Dukungan perangkat anonim zero-config (`user_id` opsional pada `devices`, `diagnoses`, `diagnosis_jobs`), indeks unik parsial `idx_devices_active_device_uuid`, kolom `claim_status` / `latest_telemetry`, serta tabel `public.device_claim_tokens` dan `public.guest_device_sessions` (RLS aktif, akses `anon`/`authenticated` dicabut penuh).

Jalankan melalui Supabase CLI:
```bash
supabase login
supabase link --project-ref uzhgqasjjncnyqxypdvt
supabase db push
```
*(Alternatif: eksekusi ketiga file SQL di atas secara berurutan di **Supabase Dashboard → SQL Editor**.)*

---

## 3. Atur Secrets Edge Functions (Server-Side Only)

```bash
supabase secrets set \
  SUPABASE_URL="https://uzhgqasjjncnyqxypdvt.supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="[SUPABASE-SERVICE-ROLE-KEY]" \
  FIXIT_ALLOWED_ORIGINS="https://fixit-sistem-pakar-diagnosis.vercel.app" \
  FIXIT_TOKEN_PEPPER="[RANDOM-LONG-HEX-SECRET]"
```

> **Kritis:** Jangan pernah menaruh `SUPABASE_SERVICE_ROLE_KEY` atau `FIXIT_TOKEN_PEPPER` di Vercel `VITE_*`, kode React, atau file `.exe` Agent. Jika menggunakan domain pratinjau tambahan, tambahkan secara aman melalui `FIXIT_ALLOWED_ORIGINS` (dipisahkan koma) tanpa menambahkan `localhost` ke daftar bawaan kode sumber.

---

## 4. Deploy 15 Supabase Edge Functions

File `supabase/config.toml` sudah mengatur `verify_jwt = false` untuk seluruh 15 Edge Functions karena fungsi melakukan verifikasi JWT Supabase Auth maupun token perangkat (`fxt_dev_...`) / sesi tamu (`fxt_guest_...`) secara langsung:

```bash
supabase functions deploy agent-register-anonymous-device --no-verify-jwt
supabase functions deploy agent-create-claim-token --no-verify-jwt
supabase functions deploy agent-rotate-credential --no-verify-jwt
supabase functions deploy agent-pair --no-verify-jwt
supabase functions deploy agent-heartbeat --no-verify-jwt
supabase functions deploy agent-poll-jobs --no-verify-jwt
supabase functions deploy agent-update-job --no-verify-jwt
supabase functions deploy agent-submit-result --no-verify-jwt
supabase functions deploy agent-disconnect --no-verify-jwt
supabase functions deploy agent-releases --no-verify-jwt
supabase functions deploy create-device-pairing --no-verify-jwt
supabase functions deploy cancel-diagnosis-job --no-verify-jwt
supabase functions deploy claim-device --no-verify-jwt
supabase functions deploy guest-device-hub --no-verify-jwt
supabase functions deploy link-device-to-account --no-verify-jwt
```

---

## 5. Konfigurasi Supabase Authentication & Realtime

1. Masuk ke **Authentication → URL Configuration** di Dashboard Supabase:
   - **Site URL:** `https://fixit-sistem-pakar-diagnosis.vercel.app`
   - **Redirect URLs:** `https://fixit-sistem-pakar-diagnosis.vercel.app/**` (tambahkan URL development lokal Anda sendiri jika diperlukan saat testing lokal).
2. Pastikan **Authentication → Providers → Email** aktif sesuai kebutuhan konfirmasi email / reset kata sandi.
3. Pastikan pada **Database → Replication (`supabase_realtime`)**, tabel `devices`, `diagnoses`, dan `diagnosis_jobs` berstatus aktif.

---

## 6. Penjadwalan Pembersihan Kedaluwarsa (Opsional `pg_cron`)

Jika Anda ingin job `pending` yang melewati `expires_at` (10 menit) serta perangkat yang tidak mengirim heartbeat > `heartbeat_timeout_seconds` (60 detik) ikut diperbarui otomatis di database bahkan saat dashboard tidak dibuka, aktifkan `pg_cron` di SQL Editor:
```sql
SELECT cron.schedule(
  'fixit-expire-stale-jobs-devices',
  '* * * * *',
  $$SELECT public.expire_stale_jobs_and_devices();$$
);
```
*(Fungsi `agent-poll-jobs`, `agent-heartbeat`, dan `isDeviceOnline()` di frontend sudah menangani validasi timeout secara real-time meskipun `pg_cron` tidak diaktifkan.)*
