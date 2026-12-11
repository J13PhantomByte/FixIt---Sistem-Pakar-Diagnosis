# Laporan Audit Keamanan — FixIt Cloud Platform

Dokumen ini merangkum kontrol keamanan yang diaudit dan diterapkan pada arsitektur **Website (Vercel HTTPS) + Supabase Cloud + Local Diagnostic Agent (.exe)**.

---

## 1. Pemisahan Rahasia & Kunci Kriptografi

- **Zero Service Role Key Exposure:**
  `SUPABASE_SERVICE_ROLE_KEY` dan `FIXIT_TOKEN_PEPPER` hanya dibaca di server-side Deno Edge Functions (`Deno.env.get(...)`) dan tidak pernah muncul di variabel `VITE_*`, bundle produksi `dist/`, maupun executable `FixIt-Diagnostic-Agent.exe`.
- **Enforced HTTPS Transport:**
  - Frontend (`src/lib/supabase.ts`): menolak URL Supabase non-`https://` pada `getSupabaseConfig()` dan `getEdgeFunctionsBaseUrl()`.
  - Agent (`agent/sync_client.py`): `validate_cloud_base_url()` menolak `http://`, string kosong, serta host loopback (`127.0.0.1`, `localhost`, `::1`). Klien `httpx.Client` menegakkan `verify=True` dan `follow_redirects=False` dengan timeout eksplisit.
- **Penyimpanan Kredensial Aman:**
  - Browser hanya menyimpan sesi user Supabase standar (`@supabase/supabase-js`, PKCE flow).
  - Agent menyimpan `device_token` hanya di **Windows Credential Manager** (`CredWriteW`/`CredReadW` via `ctypes`) atau fallback file izin `0600` pada Linux/macOS (`agent/credentials.py`).
- **Hashing & Sensor Log:**
  - Kode pairing 8 karakter dan `device_token` (`fxt_dev_...`) disimpan di PostgreSQL sebagai hash SHA-256 (+ optional HMAC/SHA-256 pepper).
  - `redact_secrets()` pada `agent/sync_client.py` menyensor pola `fxt_dev_*` dan `Bearer *` sebelum pesan error dicetak ke terminal atau ditulis ke `agent.log`.

---

## 2. Isolasi Database & Row Level Security (RLS)

- **`public.device_credentials` (Server-Only):**
  Seluruh privilege `anon` dan `authenticated` dicabut (`REVOKE ALL`) dan RLS diaktifkan tanpa policy klien, sehingga hash token perangkat tidak pernah dapat dibaca atau dimodifikasi oleh browser.
- **`public.devices`:**
  Privilege `SELECT(device_token_hash)` dan `SELECT(pairing_code_hash)` pada `device_pairings` tetap dicabut dari `anon`/`authenticated`.
- **`public.diagnosis_jobs`:**
  - User hanya dapat membaca job miliknya sendiri (`auth.uid() = user_id`).
  - User hanya dapat memasukkan job berstatus awal `pending` untuk perangkat miliknya sendiri yang belum dicabut (`device_status <> 'revoked'`).
  - Transisi `claimed`, `running`, `completed`, `failed` hanya dapat dilakukan oleh Edge Functions terautentikasi device token melalui `service_role`.
- **`public.diagnoses`:**
  Policy `diagnoses_insert_manual_own` diperketat agar klien browser tidak bisa memalsukan diagnosis Agent (`source_type = 'manual' AND device_id IS NULL AND job_id IS NULL`).
- **Atomic Job Claiming:**
  `public.claim_next_diagnosis_job(p_device_id UUID)` menggunakan `FOR UPDATE SKIP LOCKED` dan mengembalikan satu baris job per klaim sehingga mencegah *race condition* / eksekusi ganda.

---

## 3. Eliminasi Permukaan Serangan Lokal (No Local Port / No PNA / No Arbitrary Commands)

- **Penghapusan Server Lokal `127.0.0.1:47200`:**
  Seluruh modul HTTP server (`local_server.py`, `fastapi_app.py`, `security.py`, `windows_tray.py`) dan klien browser `src/services/agentClient.ts` telah dihapus permanen.
- **CSP Ketat (`vercel.json`):**
  `connect-src` hanya mengizinkan `'self'`, `https://*.supabase.co`, `wss://*.supabase.co`, dan `https://api.github.com` tanpa `http://127.0.0.1:47200` atau `http://localhost:47200`, disertai `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `HSTS`, dan `sourcemap: false`.
- **Eksekusi Read-Only Tanpa Shell Eksternal Pengguna:**
  `diagnosis_jobs` tidak menerima perintah shell atau path file bebas; Agent hanya membaca daftar `requested_symptoms` yang tervalidasi kode `G*`/`T*` dan mengeksekusi kolektor sensor read-only + Forward Chaining lokal.
- **CORS Origin Allowlist:**
  Edge Functions (`supabase/functions/_shared/cors.ts`) membatasi origin browser ke `https://fixit-sistem-pakar-diagnosis.vercel.app` (ditambah `FIXIT_ALLOWED_ORIGINS` jika dikonfigurasi server-side) tanpa `localhost` bawaan.

---

## 4. Batasan Verifikasi Lingkungan Lokal

Audit terhadap kode sumber, query RLS migrasi SQL, Edge Functions, CSP `vercel.json`, dan bundle produksi telah diverifikasi secara statis serta melalui mock contract tests; penegakan RLS & auth langsung pada instance Supabase remote baru aktif setelah pengguna menjalankan `supabase db push` dan `supabase functions deploy`.
