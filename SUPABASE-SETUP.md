# Panduan Pengaturan Supabase Cloud — FixIt

Dokumen ini memandu penerapan skema PostgreSQL, Row Level Security (RLS), secrets, Authentication, Realtime, dan 9 Edge Functions untuk **FixIt Cloud-Connected Diagnostic Platform**.

---

## 1. Prasyarat

- Project Supabase aktif (`https://[PROJECT-REF].supabase.co`).
- [Supabase CLI](https://supabase.com/docs/guides/cli) terpasang secara lokal (`supabase --version`).

---

## 2. Terapkan Migrasi Skema Database & RLS

Terdapat dua berkas migrasi aditif (tanpa *drop/reset* tabel lama):
1. `supabase/migrations/202612100001_initial_fixit_schema.sql` — Skema inti `profiles`, `devices`, `device_pairings`, `diagnoses`, `diagnosis_symptoms`, `diagnosis_results`, RLS per akun, trigger `on_auth_user_created`, dan Realtime awal.
2. `supabase/migrations/202612100002_cloud_jobs_and_credentials.sql` — Penambahan:
   - Kolom `processor_name`, `paired_at`, `is_online`, `heartbeat_timeout_seconds`, serta constraint `device_status IN ('active', 'offline', 'revoked')` pada `public.devices`.
   - Tabel terisolasi `public.device_credentials` (hak akses `anon`/`authenticated` dicabut penuh, RLS aktif tanpa policy klien).
   - Tabel antrean `public.diagnosis_jobs` dengan RLS `SELECT` & `INSERT` terbatas pada perangkat aktif milik `auth.uid()`.
   - Kolom unik `diagnoses.job_id` serta pengetatan policy `diagnoses_insert_manual_own` hanya untuk `source_type = 'manual' AND device_id IS NULL AND job_id IS NULL`.
   - Fungsi RPC `public.claim_next_diagnosis_job(p_device_id UUID)` (`FOR UPDATE SKIP LOCKED`) dan `public.expire_stale_jobs_and_devices()`.
   - Penambahan `public.diagnosis_jobs` ke publikasi `supabase_realtime`.

Jalankan melalui Supabase CLI:
```bash
supabase login
supabase link --project-ref [PROJECT-REF]
supabase db push
```
*(Alternatif: eksekusi kedua file SQL di atas secara berurutan di **Supabase Dashboard → SQL Editor**.)*

---

## 3. Atur Secrets Edge Functions (Server-Side Only)

```bash
supabase secrets set \
  SUPABASE_URL="https://[PROJECT-REF].supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="[SUPABASE-SERVICE-ROLE-KEY]" \
  FIXIT_ALLOWED_ORIGINS="https://fixit-sistem-pakar-diagnosis.vercel.app" \
  FIXIT_TOKEN_PEPPER="[RANDOM-LONG-HEX-SECRET]"
```

> **Kritis:** Jangan pernah menaruh `SUPABASE_SERVICE_ROLE_KEY` atau `FIXIT_TOKEN_PEPPER` di Vercel `VITE_*`, kode React, atau file `.exe` Agent. Jika menggunakan domain pratinjau tambahan, tambahkan secara aman melalui `FIXIT_ALLOWED_ORIGINS` (dipisahkan koma) tanpa menambahkan `localhost` ke daftar bawaan kode sumber.

---

## 4. Deploy 9 Supabase Edge Functions

File `supabase/config.toml` sudah mengatur `verify_jwt = false` untuk seluruh 9 Edge Functions karena fungsi melakukan verifikasi JWT Supabase Auth maupun token perangkat `fxt_dev_...` secara langsung:

```bash
supabase functions deploy create-device-pairing --no-verify-jwt
supabase functions deploy agent-pair --no-verify-jwt
supabase functions deploy agent-heartbeat --no-verify-jwt
supabase functions deploy agent-poll-jobs --no-verify-jwt
supabase functions deploy agent-update-job --no-verify-jwt
supabase functions deploy agent-submit-result --no-verify-jwt
supabase functions deploy cancel-diagnosis-job --no-verify-jwt
supabase functions deploy agent-disconnect --no-verify-jwt
supabase functions deploy agent-releases --no-verify-jwt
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
