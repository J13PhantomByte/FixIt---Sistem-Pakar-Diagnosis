# Dokumentasi API & Skema Cloud FixIt

Seluruh komunikasi cloud antara **Website (Vercel)**, **FixIt Diagnostic Agent (.exe)**, dan **Supabase PostgreSQL** dilakukan eksklusif melalui **HTTPS / WSS**.

Base URL Edge Functions:
```text
https://[PROJECT-REF].supabase.co/functions/v1
```

---

## 1. Supabase Edge Functions (9 Endpoint)

### A. Autentikasi Pengguna Website (Bearer Supabase Auth JWT)

| Endpoint | Method | Deskripsi | Payload / Respons Utama |
|---|---|---|---|
| `/create-device-pairing` | `POST` | Membuat kode pairing sekali pakai 8 karakter (TTL 10 menit). | Body: `{ "device_label": "..." }` → `200 { pairing_code, expires_at, expires_in_seconds, device_label }` |
| `/cancel-diagnosis-job` | `POST` | Membatalkan job diagnosis berstatus `pending` atau `claimed` milik user (`auth.uid()`). | Body: `{ "job_id": "<uuid>" }` → `200 { cancelled: true, job }` |
| `/agent-disconnect` *(mode user)* | `POST` | Mencabut akses perangkat milik user secara permanen (`revoke: true`). | Body: `{ "device_id": "<uuid>", "revoke": true }` → `200 { disconnected: true, revoked: true, device_id }` |

### B. Autentikasi Device Token Agent (`Bearer fxt_dev_...`) & Pairing Publik

| Endpoint | Method | Auth | Deskripsi & Kontrak |
|---|---|---|---|
| `/agent-pair` | `POST` | Kode Pairing (1x pakai) | Menukarkan `pairing_code` + metadata perangkat menjadi `device_id` & `device_token` baru pada `public.device_credentials`. Respons: `200 { device_id, device_token, device_name, paired_at, poll_interval_seconds, heartbeat_interval_seconds }`. |
| `/agent-heartbeat` | `POST` | `Bearer <device_token>` | Memperbarui `is_online = true`, `device_status = 'active'`, `last_seen_at`, `agent_version`, `os_version`, `processor_name`. Respons: `200 { ok: true, poll_interval_seconds, heartbeat_interval_seconds, server_time }`. Mengembalikan `401` jika dicabut. |
| `/agent-poll-jobs` | `POST` | `Bearer <device_token>` | Mengambil dan mengklaim **1 job `pending`** secara atomik melalui RPC `claim_next_diagnosis_job(p_device_id)` (`FOR UPDATE SKIP LOCKED`). Respons: `200 { job: {...} | null, poll_interval_seconds }`. |
| `/agent-update-job` | `POST` | `Bearer <device_token>` | Mengubah status job milik perangkat dari `claimed` → `running` atau `claimed`/`running` → `failed` (`error_code`, `error_message`). |
| `/agent-submit-result` | `POST` | `Bearer <device_token>` | Menerima hasil Forward Chaining pra-komputasi dari Agent (`consent_granted === true`, `X-Idempotency-Key`, validasi kode `G*`/`T*`/`R*`), menyimpan `diagnoses` + `diagnosis_symptoms` + `diagnosis_results` secara idempotent, dan jika ada `job_id`, menandai `diagnosis_jobs.status = 'completed'` + mengisi `result_id`. |
| `/agent-disconnect` *(mode agent)* | `POST` | `Bearer <device_token>` | Saat `revoke: false` (default pada `Ctrl+C`), menandai `device_status = 'offline'`, `is_online = false` tanpa mencabut token. Saat `revoke: true` (`--disconnect-cloud`), menandai `revoked` dan mencabut `device_credentials`. |
| `/agent-releases` | `GET` | Publik / `apikey` | Mengembalikan metadata rilis resmi Windows `.exe` terbaru dari GitHub Releases. |

---

## 2. Akses Langsung `@supabase/supabase-js` dari Website (Dilindungi RLS)

Website tidak memerlukan Edge Function tambahan untuk operasi baca/tulis yang sudah dijaga ketat oleh **Row Level Security (`auth.uid() = user_id`)**:
- **`public.devices`**: `SELECT` daftar perangkat milik user. Kolom rahasia `device_token_hash` tetap tersembunyi via `REVOKE SELECT`.
- **`public.diagnosis_jobs`**:
  - `INSERT` job baru oleh pemilik dengan constraint RLS: `status = 'pending'`, `device_id` adalah milik `auth.uid()`, dan `device_status <> 'revoked'`.
  - `SELECT` daftar dan status job milik sendiri.
- **`public.diagnoses`, `diagnosis_symptoms`, `diagnosis_results`**:
  - `SELECT` & `DELETE` riwayat milik `auth.uid()`.
  - `INSERT` dari browser dibatasi policy `diagnoses_insert_manual_own`: hanya diperbolehkan untuk `source_type = 'manual' AND device_id IS NULL AND job_id IS NULL`.
- **Supabase Realtime (`postgres_changes`)**:
  - Kanal `fixit-cloud-dashboard` berlangganan perubahan tabel `diagnosis_jobs`, `diagnoses`, dan `devices`.

---

## 3. Siklus Status `diagnosis_jobs`

```text
pending  ──(claim_next_diagnosis_job)──>  claimed  ──(agent-update-job)──>  running
   │                                         │                                │
   ├──(cancel-diagnosis-job)──> cancelled    ├──(cancel)──> cancelled         ├──(agent-submit-result)──> completed
   └──(expires_at lewat)──────> expired      └──(agent error)──> failed       └──(agent-update-job)─────> failed
```
