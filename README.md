# FixIt: Sistem Pakar Diagnosis Komputer & Diagnostic Agent

FixIt adalah aplikasi web sistem pakar berbasis aturan (`IF-THEN`) dengan metode **Forward Chaining** untuk mendiagnosis masalah komputer dan laptop berdasarkan gejala manual maupun telemetri perangkat keras dari **FixIt Diagnostic Agent**. Seluruh inferensi bersifat deterministik berbasis basis pengetahuan (`R01`–`R19`) dan **bukan** layanan AI generatif/LLM.

---

## Arsitektur Sistem (Supabase + Vercel + Local Windows Agent)

1. **Frontend Web (`src/` — React + TypeScript + Vite + Tailwind CSS di Vercel)**
   - Dihosting sebagai static SPA murni di Vercel (`https://fixit-ten-orcin.vercel.app`) tanpa serverless Python backend.
   - Menggunakan `@supabase/supabase-js` untuk **Supabase Auth** (daftar, konfirmasi email, masuk, lupa/reset kata sandi, ubah profil), query langsung **Supabase PostgreSQL** dengan **Row Level Security (RLS)**, dan **Supabase Realtime (`postgres_changes`)** untuk pembaruan otomatis dashboard perangkat & riwayat diagnosis.
   - Evaluasi diagnosis manual/live-telemetry di web menggunakan port TypeScript identik (`src/data/knowledgeBase.ts` & `src/engine/forwardChaining.ts`) tanpa dependensi FastAPI.

2. **Cloud Backend & Database (`supabase/` — Supabase Auth, PostgreSQL + RLS, Edge Functions, Realtime)**
   - **Database Schema & RLS** (`supabase/migrations/202612100001_initial_fixit_schema.sql`):
     - `public.profiles` (otomatis terisi via trigger `on_auth_user_created`)
     - `public.devices` (kolom sensitif `device_token_hash` dicabut hak akses `SELECT`-nya dari peran `anon` dan `authenticated`)
     - `public.device_pairings` (kode pairing single-use ber-TTL 10 menit, disimpan sebagai hash SHA-256)
     - `public.diagnoses`, `public.diagnosis_symptoms`, `public.diagnosis_results`
   - **Supabase Edge Functions** (`supabase/functions/`):
     - `device-pair`: pengguna web terautentikasi membuat kode pairing; Agent menukarkan kode pairing secara atomik menjadi `device_id` + `device_token` (`fxt_dev_...`).
     - `device-register`: memperbarui metadata perangkat & heartbeat `last_seen_at`.
     - `diagnosis-sync`: menerima hasil diagnosis Forward Chaining pra-komputasi dari Agent (`consent_granted === true`, UUID + `X-Idempotency-Key`) secara idempotent tanpa menjalankan ulang mesin aturan.
     - `device-status`: mengembalikan ringkasan perangkat dan jumlah diagnosis tersinkron.
     - `device-disconnect`: memutus perangkat dan merotasi `device_token_hash` sehingga token lama langsung tertolak (`401`).
     - `agent-releases`: mengambil metadata rilis resmi `.exe` dari GitHub Releases API secara aman.

3. **FixIt Diagnostic Agent (`agent/` — Python + PyInstaller `.exe`)**
   - Mengumpulkan telemetri perangkat keras **read-only** (`psutil`, PowerShell CIM/WMI, `/proc`, `sysctl`). Sensor yang tidak tersedia dikembalikan sebagai `null` dengan status `unsupported` tanpa pemalsuan data.
   - Menjalankan **Forward Chaining** dan **Knowledge Base** lokal (`agent/diagnosis_engine.py` + `backend/app/knowledge_base/data.py` + `backend/app/engine/`).
   - Menyimpan antrean offline-first di SQLite lokal (`agent_sync.db`) dengan retry *exponential backoff* (`5s` s.d. `300s`) dan tidak pernah menghapus catatan yang belum tersinkron.
   - Mengirim hasil diagnosis keluar melalui **HTTPS** langsung ke **Supabase Edge Functions** (`<SUPABASE_URL>/functions/v1/diagnosis-sync`) menggunakan `Bearer <device_token>` dan `X-Idempotency-Key`. Kredensial di Windows disimpan aman pada **Windows Credential Manager**.
   - Menyediakan layanan loopback lokal opsional pada `http://127.0.0.1:47200` (pairing sesi lokal, CORS allowlist + Private Network Access, validasi `Host` anti-DNS-rebinding).

---

## Struktur Folder

```text
fixit/
├── agent/                             # FixIt Diagnostic Agent (Windows .exe & CLI)
│   ├── collectors/                    # Kolektor hardware read-only (Windows/Linux/macOS)
│   ├── installer/fixit_agent.iss      # Skrip Inno Setup -> FixIt-Diagnostic-Agent-Setup.exe
│   ├── build_windows.spec             # Konfigurasi PyInstaller -> FixIt-Diagnostic-Agent.exe
│   ├── credentials.py                 # Windows Credential Manager / file 0600
│   ├── diagnosis_engine.py            # Forward Chaining lokal + metadata KB
│   ├── fact_processor.py              # Pemetaan telemetri -> fakta & sensor unsupported
│   ├── local_store.py                 # Antrean sinkronisasi offline SQLite (agent_sync.db)
│   ├── local_server.py / fastapi_app.py # Server loopback opsional 127.0.0.1:47200
│   ├── sync_client.py                 # Klien HTTPS ke Supabase Edge Functions
│   └── main.py                        # CLI Agent (--pair-cloud, --diagnose-now, --sync-now, --tray)
├── backend/
│   ├── app/
│   │   ├── knowledge_base/data.py     # Sumber aturan R01-R19 & gejala G01-G30, T01-T14
│   │   ├── engine/                    # forward_chaining.py & telemetry_mapper.py (dibundel ke Agent)
│   │   └── models/supabase_schema.sql # Referensi skema kanonis
│   └── tests/                         # Unit test Python (Forward Chaining, Agent, Sync)
├── supabase/
│   ├── config.toml                    # Konfigurasi Edge Functions
│   ├── migrations/                    # Skema PostgreSQL, RLS, Triggers, Realtime
│   └── functions/                     # device-pair, device-register, diagnosis-sync, device-status, device-disconnect, agent-releases
├── src/                               # Antarmuka Web React + TypeScript + Tailwind
│   ├── data/knowledgeBase.ts          # Basis pengetahuan web (R01-R19)
│   ├── engine/forwardChaining.ts      # Mesin Forward Chaining web + mapper telemetri
│   ├── lib/supabase.ts                # Klien @supabase/supabase-js terpusat
│   ├── services/                      # authService.ts, cloudApi.ts, realtimeClient.ts, api.ts, agentClient.ts
│   └── pages/ & components/           # UI Diagnosis, Agent PC, Alat Bantu, Riwayat
├── server.ts                          # Dev/Preview Express + Vite SPA server (tanpa API cloud)
└── vercel.json                        # Konfigurasi hosting Vite SPA Vercel + Security Headers
```

---

## Variabel Lingkungan (Environment Variables)

Salin `.env.example` menjadi `.env`. Pastikan **pemisahan kunci publik dan rahasia** selalu dijaga:

### 1. Frontend Public Variables (Vercel & Browser — Aman untuk `VITE_*`)
```env
VITE_SUPABASE_URL=https://[PROJECT-REF].supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=[SUPABASE-PUBLISHABLE-OR-ANON-KEY]
```

### 2. Supabase Edge Functions Server Secrets (Hanya di Supabase CLI — JANGAN taruh di Vercel `VITE_*` atau `.exe`)
```bash
supabase secrets set \
  SUPABASE_URL="https://[PROJECT-REF].supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="[SUPABASE-SERVICE-ROLE-KEY]" \
  FIXIT_ALLOWED_ORIGINS="https://fixit-ten-orcin.vercel.app,http://localhost:3000,http://127.0.0.1:3000" \
  FIXIT_TOKEN_PEPPER="[RANDOM-LONG-HEX-SECRET]"
```

### 3. FixIt Diagnostic Agent Lokal (Opsional di Komputer Pengguna)
```env
FIXIT_SUPABASE_URL=https://[PROJECT-REF].supabase.co
FIXIT_DASHBOARD_URL=https://fixit-ten-orcin.vercel.app
FIXIT_AGENT_PORT=47200
```

---

## Panduan Deployment Supabase & Vercel

### 1. Deploy Database Schema & RLS ke Supabase
```bash
supabase login
supabase link --project-ref [PROJECT-REF]
supabase db push
```
*(Atau jalankan isi `supabase/migrations/202612100001_initial_fixit_schema.sql` melalui Supabase SQL Editor.)*

### 2. Deploy Edge Functions ke Supabase
Setiap fungsi memvalidasi Bearer JWT pengguna Supabase atau `fxt_dev_...` device token secara langsung, sehingga di-deploy dengan `--no-verify-jwt` agar token perangkat revocable diterima dengan benar:
```bash
supabase functions deploy device-pair --no-verify-jwt
supabase functions deploy device-register --no-verify-jwt
supabase functions deploy diagnosis-sync --no-verify-jwt
supabase functions deploy device-status --no-verify-jwt
supabase functions deploy device-disconnect --no-verify-jwt
supabase functions deploy agent-releases --no-verify-jwt
```

### 3. Konfigurasi Supabase Authentication
Di Dashboard Supabase (**Authentication → URL Configuration**):
- **Site URL**: `https://fixit-ten-orcin.vercel.app`
- **Redirect URLs**:
  - `https://fixit-ten-orcin.vercel.app/**`
  - `http://localhost:3000/**`

### 4. Deploy Frontend ke Vercel
1. Hubungkan repositori ke Vercel (Framework Preset: `Vite`, Build Command: `npm run build`, Output Directory: `dist`).
2. Tambahkan `VITE_SUPABASE_URL` dan `VITE_SUPABASE_PUBLISHABLE_KEY` di **Vercel Project Settings → Environment Variables**.
3. `vercel.json` otomatis menerapkan rewrite SPA dan header keamanan HTTP (`Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`), serta `vite.config.ts` menonaktifkan production source map (`sourcemap: false`).

---

## Panduan Menjalankan Lokal & Pengujian

```bash
# 1. Jalankan frontend dev server (port 3000)
npm ci
npm run dev

# 2. Verifikasi kualitas TypeScript, Lint, Format, Unit Test & Production Build
npm run format:check
npm run lint
npm test
npm run build

# 3. Verifikasi Forward Chaining Python, Local Agent, & Cloud Sync Contract
python3 -m compileall -q agent backend
python3 -m unittest backend/tests/test_diagnosis.py backend/tests/test_agent.py backend/tests/test_local_diagnosis_sync.py -v
```

Lihat **`README-INSTALLATION.md`** untuk panduan lengkap instalasi Agent Windows (`.exe` / Inno Setup), pairing cloud CLI, mode offline retry, dan pemecahan masalah.
