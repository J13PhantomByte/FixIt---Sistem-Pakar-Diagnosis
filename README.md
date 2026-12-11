# FixIt: Sistem Pakar Diagnosis Komputer (Cloud-Connected Platform)

FixIt adalah platform sistem pakar berbasis aturan (`IF-THEN`) dengan metode **Forward Chaining** untuk mendiagnosis permasalahan komputer dan laptop menggunakan basis pengetahuan deterministik (`R01`–`R19`, `G01`–`G30`, `T01`–`T14`). FixIt **bukan** aplikasi AI generatif dan tidak bergantung pada LLM atau machine learning eksternal.

---

## Arsitektur Sistem ("Online Multiplayer Architecture")

FixIt memisahkan klien web dan klien PC Agent sepenuhnya agar komunikasi berjalan aman melalui **Supabase Cloud**:

1. **Website Client (`src/` — React 19 + TypeScript + Vite + Tailwind CSS di Vercel)**
   - Dihosting sebagai static SPA murni (`https://fixit-sistem-pakar-diagnosis.vercel.app`) tanpa server Python dan tanpa koneksi ke `127.0.0.1` / `localhost` / port `47200`.
   - Menggunakan `@supabase/supabase-js` (HTTPS/WSS wajib) untuk **Supabase Auth**, query **PostgreSQL + RLS**, memicu job diagnosis jarak jauh pada `diagnosis_jobs`, dan berlangganan pembaruan langsung via **Supabase Realtime** (`diagnosis_jobs`, `diagnoses`, `devices`).
   - Diagnosis gejala manual pada tab **Diagnosis** berjalan langsung di browser via port TypeScript deterministik (`src/data/knowledgeBase.ts` & `src/engine/forwardChaining.ts`).

2. **Supabase Cloud Backend (`supabase/` — Auth, PostgreSQL + RLS, Edge Functions, Realtime)**
   - **Database & RLS** (`supabase/migrations/202612100001_initial_fixit_schema.sql` & `202612100002_cloud_jobs_and_credentials.sql`):
     - `public.profiles`, `public.devices`, `public.device_pairings`, `public.device_credentials` (terisolasi server-only), `public.diagnosis_jobs`, `public.diagnoses`, `public.diagnosis_symptoms`, `public.diagnosis_results`.
     - Fungsi RPC atomik `public.claim_next_diagnosis_job(p_device_id UUID)` (`FOR UPDATE SKIP LOCKED`) mencegah *double-claim* job dan `public.expire_stale_jobs_and_devices()` menandai job/heartbeat kedaluwarsa.
   - **9 Supabase Edge Functions** (`supabase/functions/`):
     - `create-device-pairing`, `agent-pair`, `agent-heartbeat`, `agent-poll-jobs`, `agent-update-job`, `agent-submit-result`, `cancel-diagnosis-job`, `agent-disconnect`, `agent-releases`.

3. **Local Diagnostic Agent (`agent/` — Aplikasi Terminal Python + PyInstaller `.exe`)**
   - Berjalan sebagai **aplikasi terminal terlihat** (`console=True`, tanpa HTTP server lokal, tanpa port mendengarkan, tanpa system tray hiding).
   - Terhubung keluar eksklusif lewat **HTTPS** (`httpx` TLS `verify=True` dengan timeout eksplisit, connection pooling, dan *exponential backoff* saat offline).
   - Memindai perangkat keras **read-only** (`psutil`, PowerShell CIM/WMI, `/proc`, `sysctl`) hanya saat mengeksekusi job/`--diagnose-now`/`--self-check`. Sensor tak tersedia dicatat jujur sebagai `null` + `unsupported`.
   - Menjalankan **Forward Chaining lokal** (`agent/diagnosis_engine.py` + `backend/app/knowledge_base/data.py`), menyimpan antrean SQLite offline (`agent_sync.db`), lalu mengunggah hasil ke `agent-submit-result`.
   - Kredensial disimpan aman di **Windows Credential Manager** (atau file `0600` pada POSIX). Menekan `Ctrl+C` mengirim status `Offline` tanpa mencabut token.

---

## Struktur Repositori

```text
fixit/
├── agent/                             # FixIt Diagnostic Agent v2.0.0 (Terminal Worker HTTPS)
│   ├── collectors/                    # Kolektor sensor read-only Windows/Linux/macOS
│   ├── installer/fixit_agent.iss      # Inno Setup -> FixIt-Diagnostic-Agent-Setup.exe
│   ├── build_windows.spec             # PyInstaller (console=True) -> FixIt-Diagnostic-Agent.exe
│   ├── autostart.py                   # Startup Windows opsional (HKCU Run) dengan terminal terlihat
│   ├── credentials.py                 # Windows Credential Manager / file 0600
│   ├── diagnosis_engine.py            # Mesin Forward Chaining lokal + metadata KB
│   ├── fact_processor.py              # Pemetaan telemetri + gejala -> fakta & unsupported sensors
│   ├── local_store.py                 # Antrean offline SQLite + exponential backoff
│   ├── sync_client.py                 # Klien HTTPS keluar ke Edge Functions Supabase
│   └── main.py                        # Entry point terminal (interaktif, CLI, & worker loop)
├── backend/
│   ├── app/
│   │   ├── knowledge_base/data.py     # Sumber aturan R01-R19 & gejala G01-G30, T01-T14
│   │   ├── engine/                    # forward_chaining.py & telemetry_mapper.py
│   │   └── models/supabase_schema.sql # Referensi skema SQL kanonis
│   └── tests/                         # Suite unit test Python (23 pengujian)
├── supabase/
│   ├── config.toml                    # Konfigurasi verify_jwt = false untuk semua Edge Functions
│   ├── migrations/                    # Migrasi SQL skema, RLS, RPC atomik, Realtime
│   └── functions/                     # 9 Edge Functions + _shared helpers
├── src/                               # Antarmuka Web React + TypeScript + Tailwind
│   ├── components/CloudSyncSection.tsx# Dashboard Auth, Pairing, Remote Job & Tracker, Perangkat
│   ├── lib/supabase.ts                # Klien @supabase/supabase-js (HTTPS wajib)
│   ├── services/                      # authService.ts, cloudApi.ts, realtimeClient.ts, api.ts
│   └── pages/                         # LandingPage, DiagnosisPage, AgentPage, ToolsPage, HistoryPage
└── vercel.json                        # Rewrite SPA & CSP tanpa localhost/47200
```

---

## Daftar Dokumentasi Proyek

- [`README-INSTALLATION.md`](./README-INSTALLATION.md) — Panduan instalasi & build `.exe` Windows serta penggunaan terminal Agent.
- [`SUPABASE-SETUP.md`](./SUPABASE-SETUP.md) — Migrasi database SQL, RLS, secrets, Auth redirect URLs, dan deployment 9 Edge Functions.
- [`VERCEL-DEPLOYMENT.md`](./VERCEL-DEPLOYMENT.md) — Konfigurasi environment `VITE_*` dan security headers Vercel.
- [`AGENT-PAIRING.md`](./AGENT-PAIRING.md) — Alur pairing interaktif & CLI, lifecycle heartbeat `Online`/`Offline`, dan pencabutan perangkat.
- [`API-DOCUMENTATION.md`](./API-DOCUMENTATION.md) — Kontrak endpoint Edge Functions, skema RPC/PostgreSQL, dan tabel status job.
- [`SECURITY-AUDIT.md`](./SECURITY-AUDIT.md) — Hasil audit keamanan, pemisahan kunci, RLS, dan kontrol kredensial.
- [`MIGRATION-REPORT.md`](./MIGRATION-REPORT.md) — Ringkasan transformasi arsitektur dari loopback lokal menuju platform cloud penuh.
- [`TEST-REPORT.md`](./TEST-REPORT.md) — Hasil verifikasi build, lint, format, unit test Python/TypeScript, serta langkah uji live cloud/Windows.
