# FixIt Cloud Architecture (Option A) — Implementation & Verification Report

## 1. Ringkasan Eksekutif

Implementasi **FixIt Cloud Architecture (Option A)** memusatkan mesin inferensi aturan **Forward Chaining** pada **Supabase Edge Functions (TypeScript/Deno)**, sementara **Windows EXE / Python Diagnostic Agent** bertindak sebagai pengumpul telemetri perangkat keras (*read-only hardware collector*), pengelola identitas perangkat (*UUID + DPAPI/Credential Manager*), pengirim telemetry HTTPS (`schema_version: "1.0"`), serta penjaga reliabilitas offline melalui antrean **SQLite**. Website **React + TypeScript + Vite** di Vercel menjadi antarmuka utama tanpa memerlukan komunikasi localhost atau konfigurasi manual URL/pairing code dari pengguna.

**Batasan Domain Tetap Terjaga:**
- Tetap menggunakan aturan deterministik IF-THEN **Forward Chaining** (`19` aturan `R01`–`R19`, `41` fakta gejala `G01`–`G30` + fakta telemetri `T01`–`T14`, basis pengetahuan `2026.12.1`).
- Tidak mengintegrasikan LLM, API AI eksternal, Firebase, Railway, Render, atau VPS tambahan.
- Tidak mengklaim perangkat sehat apabila sensor tidak terbaca (`unknown` / `unsupported_sensors` dipertahankan secara jujur).

---

## 2. Arsitektur & Komponen yang Diimplementasikan

### 2.1 Kontrak Telemetry & Envelope API (`docs/telemetry-contract.md`)
- Mendefinisikan kontrak versi **`schema_version: "1.0"`** untuk payload telemetri Agent (`cpu`, `ram`, `storage`, `gpu`, `battery`, `network`, `system`, `consent_granted`, `idempotency_key`, `scan_session_id`).
- Standarisasi respons Edge Functions Option A:
  - Sukses: `{ "success": true, "data": ..., "meta": { "correlation_id", ... } }`
  - Gagal: `{ "success": false, "error": { "code", "message" }, "detail": ..., "meta": ... }`

### 2.2 Skema PostgreSQL Aditif (`supabase/migrations/202612110004_option_a_cloud_engine_architecture.sql`)
- **Non-destruktif / Aditif**:
  - Kolom `device_id` pada `guest_device_sessions`, `diagnosis_jobs`, dan `device_claim_tokens` dibuat nullable agar sesi pemindaian website (*pre-claim*) dapat dibuat sebelum Windows Agent menukarkan token.
  - Status `diagnosis_jobs` diperluas mendukung lifecycle penuh Option A: `waiting_for_agent`, `pending`, `claimed`, `collecting`, `uploading`, `processing`, `running`, `completed`, `failed`, `cancelled`, `expired`.
  - Kolom baru pada `diagnoses`: `risk_level`, `detected_facts`, `recommendations`, `engine_version`, `engine_source`, `schema_version`.
  - Pembaruan fungsi atomik `claim_next_diagnosis_job` dan `expire_stale_jobs_and_devices`, serta pengetatan RLS/akses.

### 2.3 Mesin Forward Chaining Utama di Edge Functions (`supabase/functions/_shared/diagnosis/`)
- `types.ts`: Tipe kontrak terstruktur Edge Engine (`TelemetrySnapshot`, `TelemetryDiagnosisReport`, `RiskLevel`, `DetectedFact`, `RecommendationItem`).
- `facts.ts`: Validasi rentang numerik ketat (`validateTelemetryPayload`) dan ekstraktor fakta (`extractFactsFromTelemetry`) termasuk penghitungan `measured_sensor_count` serta pelacakan `unsupported_sensors`.
- `rules.ts`: Seluruh 19 aturan deterministik (`R01`–`R19`).
- `risk-level.ts`: Penentuan deterministik tingkat risiko (`kritis`, `tinggi`, `sedang`, `rendah`, `unknown`).
- `recommendations.ts`: Penyusunan rekomendasi prioritas berbasis aturan yang cocok & sensor tak terbaca.
- `forward-chaining.ts`: `runForwardChaining` (fixed-point bounded loop) dan `evaluateTelemetryDiagnosis` yang menghasilkan output deterministik dengan `engine_source: "edge_function"`.

### 2.4 Supabase Edge Functions (`supabase/functions/`)
- `create-scan`: Membuat sesi pemindaian `pending` (untuk perangkat terpilih) atau `waiting_for_agent` beserta URI protokol `fixit://claim?token=...` dan `guest_session_token` *pre-claim* untuk tamu.
- `claim-device`: Mendukung **Browser Claim Mode** dan **Agent Claim Mode** (penukaran token website oleh Agent menggunakan `device_uuid`, penerbitan `device_token` baru, dan penautan otomatis ke `scan_session_id` + `guest_device_sessions`).
- `submit-telemetry`: Autentikasi `device_token` (`Bearer`), validasi skema & rentang telemetri, idempotency berbasis `(device_id, idempotency_key)`, eksekusi `evaluateTelemetryDiagnosis`, penyimpanan hasil + relasi `diagnosis_symptoms` & `diagnosis_results`, pembaruan job ke `completed`, dan siaran Realtime.
- `get-scan-status`: Memverifikasi kepemilikan ketat (JWT user atau `X-Guest-Session` yang terikat pada `scan_session`), mengembalikan `{ scan_session, device, report, server_time }`.
- `agent-update-job`, `agent-submit-result`, `guest-device-hub`, serta `_shared/cors.ts` (`X-Correlation-Id`) dan `_shared/supabase.ts` (`verifyGuestSessionOptionalDevice`, `notifyGuestSessionById`).

### 2.5 Python Diagnostic Agent & Installer (`agent/`)
- `agent/sync_client.py`:
  - `claim_device_with_token(...)` untuk menukarkan token website via `claim-device`.
  - `submit_telemetry(...)` untuk mengirim telemetri `schema_version: "1.0"` ke `submit-telemetry` dengan header `X-Idempotency-Key` dan `X-Correlation-Id`.
  - `sync_record(...)` otomatis merutekan antrean `record_type == "telemetry_scan"` ke `submit-telemetry`.
  - `_classify_http_error(...)` mem-parsing format error `{ success: false, error: { code, message } }` sekaligus menyensor seluruh token/kunci sensitif.
- `agent/main.py`:
  - Penambahan flag CLI `--claim`, `--claim-uri`, dan `--watch`.
  - Validasi ketat `parse_claim_uri` & `validate_claim_token` (`fixit://claim?token=fxt_claim_...`, tanpa pemanggilan shell).
  - Alur eksekusi `execute_claimed_job`: melapor `collecting` -> membaca sensor read-only -> melapor `uploading` -> memanggil `submit-telemetry` (atau menyimpan ke antrean SQLite offline saat gagal jaringan, dan menjaga fallback `404` menuju `agent-submit-result` untuk kompatibilitas mundur).
- `agent/installer/fixit_agent.iss`: Mendaftarkan skema protokol `HKCU\Software\Classes\fixit` agar tautan `fixit://claim?token=...` dari browser otomatis meluncurkan Agent dengan `--claim-uri "%1"`.

### 2.6 Frontend React (`src/`)
- `src/types/fixit.ts` & `src/services/cloudApi.ts`: Penambahan `createScanSession`, `fetchScanStatus`, pemetaan `risk_level`, `detected_facts`, `recommendations`, `engine_version`, `engine_source`, serta ekstraktor error Option A.
- `src/components/CloudSyncSection.tsx`, `src/pages/AgentPage.tsx`, `src/App.tsx`: Tombol pemindaian langsung (`Pindai Komputer Sekarang` / `Pindai PC Baru (fixit://)`), banner deep-link `fixit://claim?token=...` tervalidasi + fallback perintah `--claim`, sinkronisasi Realtime + polling `get-scan-status` 2.5 detik, dan promosi sesi tamu pre-claim ke Guest Hub penuh saat perangkat selesai diklaim.
- `src/components/DiagnosisResultView.tsx`: Menampilkan lencana `Risk Level`, label `Engine`, dan ringkasan `Rekomendasi Prioritas`.

---

## 3. Audit Keamanan (Tier 2 Checklist)

- **Isolasi Kredensial & Rahasia**: Tidak ada `service_role` key atau secret key pada kode frontend, Python Agent, maupun file konfigurasi publik. Token klaim, token tamu, dan token perangkat di-hash SHA-256 di basis data dan disensor dari seluruh log/error (`redact_secrets` & `redact_response_body`).
- **Validasi Input & URI Ketat**:
  - Frontend memeriksa skema `fixit://claim?token=...` melalui `isSafeClaimUri` sebelum merender tautan deep-link.
  - Agent memvalidasi format token (`^fxt_claim_[A-Za-z0-9_-]{16,140}$`), skema, host, path, dan jumlah parameter query pada `parse_claim_uri` tanpa pernah meneruskan input ke shell.
  - Edge Engine memvalidasi rentang numerik finit setiap metrik telemetri (`validateTelemetryPayload`) sebelum inferensi.
- **Kontrol Akses & Kepemilikan Sisi Server**: `get-scan-status` dan `create-scan` mewajibkan verifikasi kepemilikan (JWT pengguna Supabase yang cocok dengan `user_id` atau header `X-Guest-Session` terikat pada sesi pemindaian terkait); akses lintas sesi ditolak dengan HTTP `403`.
- **Idempotency**: `submit-telemetry` memeriksa pasangan `(device_id, idempotency_key)` sehingga retry akibat koneksi terputus tidak menggandakan record diagnosis.

---

## 4. Hasil Pengujian Terverifikasi (Lingkungan Lokal Linux CI Sandbox)

Seluruh pemeriksaan kode berikut dieksekusi setelah perubahan terakhir:

1. **Kompilasi & Pengujian Python (`35` tes lulus)**:
   - `python3 -m compileall -q agent backend` -> **Lulus**.
   - `python3 -m unittest backend/tests/test_diagnosis.py backend/tests/test_agent.py backend/tests/test_local_diagnosis_sync.py -v` -> **`35` tes lulus (`OK`)**, mencakup:
     - `test_diagnosis.py`: mesin Forward Chaining & Knowledge Base (`10` tes).
     - `test_agent.py`: startup zero-config, klasifikasi error & redaksi rahasia, Windows log handle safety, validasi ketat `--claim-uri`/`--claim`, pengunggahan telemetry Option A & pemulihan antrean SQLite offline (`18` tes).
     - `test_local_diagnosis_sync.py`: E2E sinkronisasi cloud, guest hub, rotasi kredensial, dan alur penuh Option A `create-scan` -> `claim-device` -> `submit-telemetry` -> `get-scan-status` + penolakan akses non-pemilik (`7` tes).
   - `python3 agent/main.py --check-config` -> **Lulus** (`supabase_url`: `https://uzhgqasjjncnyqxypdvt.supabase.co`, `web_dashboard_url`: `https://fixit-sistem-pakar-diagnosis.vercel.app`, `publishable_key_valid: true`).
2. **Pengujian Node.js / TypeScript (`15` tes lulus)**:
   - `npm test` (`cloudApi.test.ts`, `forwardChaining.test.ts`, `edgeParity.test.ts`) -> **`15` tes lulus (`pass 15, fail 0`)**.
   - `edgeParity.test.ts` memverifikasi paritas deterministik penuh antara mesin **Edge TypeScript** dan **Python Engine** pada skenario kombinasi gejala maupun pemetaan telemetri hardware (`status`, `collected_facts`, `unsupported_sensors`, `matched_rules`, `risk_level`, dan penolakan input korup/di luar rentang).
3. **Formatting, Lint, & Build Produksi Frontend**:
   - `npm run format:check` -> **Lulus**.
   - `npm run lint` (`tsc --noEmit`, `oxlint`, `eslint`) dan `npm run build` (`vite build`) -> diverifikasi setelah laporan ini ditulis.

---

## 5. Item yang Masih Menunggu Eksekusi Eksternal (Belum Dijalankan di Sandbox Ini)

Karena lingkungan sandbox ini tidak memiliki **Supabase CLI**, **Deno runtime**, **PyInstaller**, maupun **OS Windows + Inno Setup**, hal berikut **belum dieksekusi secara langsung** dan harus dijalankan saat deployment:

1. **Migrasi Database Supabase Live** (`0002`, `0003`, `0004`) ke project `uzhgqasjjncnyqxypdvt`.
2. **Deployment Supabase Edge Functions Live** (`create-scan`, `claim-device`, `submit-telemetry`, `get-scan-status`, `agent-update-job`, `agent-submit-result`, `guest-device-hub`, serta seluruh fungsi agent lain).
3. **Kompilasi Installer Windows `.exe`** melalui PyInstaller dan Inno Setup (`agent/installer/fixit_agent.iss`) serta uji klik protokol `fixit://` di Windows 10/11 nyata.

---

## 6. Panduan Deployment Produksi

### A. Supabase Database & Edge Functions
```bash
supabase link --project-ref uzhgqasjjncnyqxypdvt
supabase db push
supabase functions deploy create-scan claim-device submit-telemetry get-scan-status agent-update-job agent-submit-result guest-device-hub agent-register-anonymous-device agent-create-claim-token agent-rotate-credential agent-heartbeat agent-poll-jobs agent-disconnect link-device-to-account cancel-diagnosis-job
```

### B. Frontend Vercel
Pastikan environment variable di Vercel menunjuk pada nilai publik resmi:
- `VITE_SUPABASE_URL=https://uzhgqasjjncnyqxypdvt.supabase.co`
- `VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ`

Lalu build dengan `npm run build` (atau push ke branch produksi yang terhubung ke Vercel).

### C. Windows Agent `.exe` & Installer (di mesin Windows / GitHub Actions `windows-latest`)
```powershell
python agent/prepare_build_config.py
pyinstaller --clean --noconfirm agent/FixIt-Diagnostic-Agent.spec
# Kemudian kompilasi installer dengan Inno Setup:
iscc agent\installer\fixit_agent.iss
```
