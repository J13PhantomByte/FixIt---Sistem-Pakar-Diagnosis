# Laporan Pengujian & Verifikasi — FixIt Cloud Platform v2.0.0

Dokumen ini mencatat seluruh pengujian yang **benar-benar dijalankan** pada lingkungan lokal beserta cakupan verifikasi mock vs kebutuhan verifikasi live pada Supabase, Vercel, dan Windows `.exe`.

---

## 1. Pengujian Unit & Integrasi Lokal (Lulus)

### A. Python Backend, Forward Chaining & Agent Worker
- **Perintah:**
  - `python3 -m compileall -q agent backend`
  - `python3 -m unittest backend/tests/test_diagnosis.py backend/tests/test_agent.py backend/tests/test_local_diagnosis_sync.py -v`
- **Hasil:** **23 / 23 tes lulus (`OK` dalam ~0.77 detik)**:
  - `test_diagnosis.py` (10 tes): Verifikasi aturan Forward Chaining `R01`–`R19`, gejala kosong/invalid, lintas kategori, tidak ada kecocokan, dan validator telemetri.
  - `test_agent.py` (8 tes):
    - `HardwareCollector` membaca sistem riil dan menandai sensor tak tersedia sebagai `null`/`unsupported`.
    - Klasifikasi ambang sensor (`normal`, `warning`, `critical`, `unsupported`).
    - Penegakan URL backend `https://` (`validate_cloud_base_url` menolak HTTP, string kosong, `localhost`, `127.0.0.1`, `::1`) & penyensoran secret (`redact_secrets`).
    - Perhitungan *exponential backoff* (`2.5s` → `30s`), eksekusi `agent/main.py --self-check`, startup tanpa pairing yang keluar bersih tanpa server HTTP lokal, dan siklus penuh `run_worker_loop` (`agent-heartbeat`, `agent-poll-jobs`, `agent-update-job`, `agent-submit-result`, serta `agent-disconnect` `revoke=false`).
  - `test_local_diagnosis_sync.py` (5 tes):
    - Pemetaan fakta `build_local_facts` dan eksekusi Forward Chaining lokal dengan `job_id`.
    - Antrean SQLite offline `agent_sync.db` + *exponential backoff* (`5s`..`300s`) + pencegahan penghapusan otomatis sebelum `synced`.
    - Penyimpanan kredensial lokal POSIX `0600` (`AgentCredentialStore`).
    - Simulasi kontrak 8 Edge Functions (`MockSupabaseEdgeRouter`): pairing 1x pakai, mencegah *double-claim* job, transisi `pending → claimed → running → completed`, pemulihan koneksi offline, idempotensi `X-Idempotency-Key`, pembatasan kepemilikan `cancel-diagnosis-job`, disconnect `Ctrl+C` (`offline`), dan pencabutan permanen (`401`).

### B. Frontend TypeScript, Engine & Cloud Client
- **Perintah:** `npm test` (`node --import tsx --test src/services/cloudApi.test.ts src/engine/forwardChaining.test.ts`)
- **Hasil:** **8 / 8 tes lulus**:
  - Mesin Forward Chaining TypeScript (`R01`–`R19`, `diagnoseTelemetrySnapshot`).
  - Validasi HTTPS wajib pada `getSupabaseConfig()` dan `getEdgeFunctionsBaseUrl()`.
  - Evaluasi akurasi `isDeviceOnline()` (`active` + heartbeat fresh vs timeout >65s vs `offline` vs `revoked`).
  - Alur `authService` (`signUpWithSupabase`, `signInWithSupabase`, reset password, update profil).
  - Kontrak `cloudApi` (menggunakan Supabase client/fetch mock) untuk `create-device-pairing`, `createCloudDiagnosisJob`, `cancel-diagnosis-job`, `fetchCloudDiagnosisJobs`, `fetchCloudDevices`, `fetchCloudSyncStatus`, `fetchCloudDiagnoses`, `fetchCloudDiagnosisDetail`, `saveWebDiagnosisToSupabase`, `deleteCloudDiagnosis`, dan `agent-disconnect`.
  - Langganan Supabase Realtime untuk tabel `diagnosis_jobs`, `diagnoses`, dan `devices` serta fallback polling.

---

## 2. Verifikasi Build, Typecheck, Lint, Format & Keamanan Bundle

| Pemeriksaan | Perintah | Hasil |
|---|---|---|
| Format Prettier | `npm run format:check` | **Lulus** — seluruh berkas terformat konsisten. |
| Typecheck & Linter | `npm run lint` (`tsc --noEmit && oxlint && eslint`) | **Lulus** — `0 errors`. |
| Production Build | `npm run build` (`vite build`) | **Lulus** — `77 modules transformed` ke `dist/`. |
| Audit Kebersihan `dist/` & Repo | `grep` terhadap `127.0.0.1:47200`, `localhost:47200`, `local_server`, `fastapi_app`, `windows_tray`, `agentClient`, `SUPABASE_SERVICE_ROLE_KEY` | **Bersih** — `0` kecocokan pada `dist/` maupun kode aktif (selain penolakan eksplisit `127.0.0.1`/`localhost`/`::1` di `validate_cloud_base_url`). |

---

## 3. Cakupan Simulasi vs Langkah Verifikasi Live (Diperlukan di Cloud & Windows)

Pengujian di atas memverifikasi seluruh logika lokal, skema, tipe TypeScript, dan kontrak Edge Functions menggunakan router/klien tiruan (*mock*) di sandbox Linux tanpa kredensial Supabase/Vercel live, tanpa runtime `httpx`/`psutil` di sandbox minimal, dan tanpa kompilator Windows PyInstaller.

Langkah berikut perlu dijalankan pada lingkungan produksi Anda:
1. **Supabase Cloud:** Jalankan `supabase db push`, atur secrets (`SUPABASE_SERVICE_ROLE_KEY`, `FIXIT_ALLOWED_ORIGINS`, `FIXIT_TOKEN_PEPPER`), dan deploy seluruh 9 Edge Functions (`--no-verify-jwt`).
2. **Vercel:** Set `VITE_SUPABASE_URL` & `VITE_SUPABASE_PUBLISHABLE_KEY` lalu redeploy.
3. **Windows 10/11 / GitHub Actions:** Jalankan `agent\build_windows.bat` (atau workflow `.github/workflows/release-agent.yml` pada tag `v2.0.0`), jalankan `FixIt-Diagnostic-Agent.exe`, uji pairing interaktif, eksekusi remote **Minta Diagnosis Agent**, matikan dengan `Ctrl+C` (verifikasi status **Offline**), nyalakan ulang (verifikasi **Online**), dan uji pencabutan perangkat.
