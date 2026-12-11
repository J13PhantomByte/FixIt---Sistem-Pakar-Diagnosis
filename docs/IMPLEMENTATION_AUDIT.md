# Audit Implementasi FixIt Menuju Arsitektur Cloud Option A

Tanggal Audit: 2026-12-11  
Lingkup: Frontend Vercel (`React + TypeScript + Vite`), Backend Cloud (`Supabase Auth + PostgreSQL + Edge Functions + Realtime`), Mesin Sistem Pakar (`Forward Chaining`), dan Klien Desktop (`Python Diagnostic Agent`).

---

## 1. Ringkasan Kondisi Saat Ini

Repositori **FixIt** saat ini sudah memiliki fondasi hybrid berbasis cloud yang fungsional dan terverifikasi pada baseline:

1. **Frontend (`src/`)**:
   - Stack: React 19, TypeScript, Vite 8, Tailwind CSS v4 (`@supabase/supabase-js`).
   - Hosting target: Vercel (`https://fixit-sistem-pakar-diagnosis.vercel.app/`).
   - Mendukung diagnosis manual di browser (`src/engine/forwardChaining.ts`, `src/pages/DiagnosisPage.tsx`), halaman riwayat (`src/pages/HistoryPage.tsx`), daftar alat bantu OS (`src/pages/ToolsPage.tsx`), dan dashboard Agent & Cloud (`src/pages/AgentPage.tsx`, `src/components/CloudSyncSection.tsx`).
   - Sudah mendukung mode tamu terisolasi (`guest-device-hub`, `X-Guest-Session`) dan mode akun terautentikasi (`Supabase Auth`, RLS, Realtime).

2. **Mesin Forward Chaining (`backend/` & `src/`)**:
   - Basis pengetahuan terdeklarasi (`KNOWLEDGE_BASE_VERSION = "2026.12.1"`): **6 kategori**, **41 gejala/fakta** (`G01`–`G30` dan `T01, T02, T04, T06, T08, T09, T10, T11, T12, T13, T14`), **19 aturan IF-THEN** (`R01`–`R19`), serta **10 alat bantu diagnostik**.
   - Aturan evaluasi deterministik (`MIN_PARTIAL_MATCH_PERCENT = 50.0`), pengurutan deterministik (`full` dulu, lalu `-match_percentage`, `-matched_count`, prioritas kategori, lalu `rule_id`).
   - Saat ini, untuk diagnosis perangkat dari Agent, Forward Chaining dijalankan **di Python lokal (`agent/diagnosis_engine.py`)** lalu hasilnya dikirim ke `agent-submit-result`.

3. **Database & Edge Functions (`supabase/`)**:
   - Migrasi saat ini:
     - `202612100001_initial_fixit_schema.sql`: `profiles`, `devices`, `device_pairings`, `diagnoses`, `diagnosis_symptoms`, `diagnosis_results` + RLS.
     - `202612100002_cloud_jobs_and_credentials.sql`: `device_credentials`, `diagnosis_jobs`, `claim_next_diagnosis_job`, `expire_stale_jobs_and_devices`.
     - `202612100003_zero_config_anonymous_devices.sql`: `device_uuid`, `claim_status`, `device_claim_tokens`, `guest_device_sessions`.
   - Edge Functions eksisting: `agent-register-anonymous-device`, `agent-pair`, `agent-create-claim-token`, `claim-device`, `agent-heartbeat`, `agent-poll-jobs`, `agent-update-job`, `agent-submit-result`, `agent-rotate-credential`, `agent-disconnect`, `agent-releases`, `create-device-pairing`, `cancel-diagnosis-job`, `guest-device-hub`, `link-device-to-account`.

4. **Python Desktop Agent (`agent/`)**:
   - Kolektor read-only (`agent/collectors/collector.py`, `windows.py`, `linux.py`, `macos.py`) dengan integrasi `psutil` / WMI / sysfs dan penanganan sensor tidak tersedia (`None` + status `unsupported`).
   - Penyimpanan kredensial aman (`agent/credentials.py`: Windows Credential Manager / DPAPI fallback) dan antrean offline SQLite WAL (`agent/local_store.py`).
   - Konfigurasi zero-config tertanam (`agent/embedded_config.py`, `agent/config.py`) untuk `https://uzhgqasjjncnyqxypdvt.supabase.co`.

---

## 2. Gap Analisis terhadap Arsitektur Cloud Option A

| Aspek | Kondisi Sebelum Option A | Target Arsitektur Option A |
|---|---|---|
| **Lokasi Mesin Forward Chaining Utama** | Berjalan di Python lokal (`agent/diagnosis_engine.py`), Edge Function hanya menyimpan output `matched_rules`. | **TypeScript di Supabase Edge Functions** (`supabase/functions/_shared/diagnosis/`) menjadi mesin utama untuk semua telemetry scan. Python engine dipertahankan sebagai offline CLI fallback & referensi parity test. |
| **Alur Scan dari Website ("Scan My Computer")** | Website hanya dapat mengirim job jika perangkat sudah terdaftar; tidak ada endpoint terpadu `create-scan` atau `get-scan-status`. | Endpoint `create-scan` mendukung pembuatan scan session baik saat device sudah tertaut maupun saat menunggu Agent diklaim (`waiting_for_agent` + `fixit://claim?token=...`). Endpoint `get-scan-status` menyediakan pembacaan status terotorisasi. |
| **Klaim Perangkat dua arah** | Hanya Agent -> buat `claim_token` -> Website tukar token. | Mendukung penuh alur Agent->Website **dan** Website->Agent (`fixit://claim?token=...` / `--claim <token>`) lewat `claim-device`. |
| **Pengiriman Telemetry Agent** | Agent mengirim hasil inferensi ke `agent-submit-result`. | Agent mengirim telemetry mentah tervalidasi (`schema_version: "1.0"`) ke `submit-telemetry`; Edge Function melakukan validasi ketat, ekstraksi fakta, Forward Chaining, penilaian `risk_level`, penyusunan `recommendations`, lalu menyimpan laporan secara atomik. |
| **State Machine Scan** | `pending`, `claimed`, `running`, `completed`, `failed`, `expired`, `cancelled`. | Ditambah granularitas status `waiting_for_agent`, `collecting`, `uploading`, `processing`, plus indikator UI `pending_sync` untuk antrean offline SQLite Agent. |
| **Output Laporan** | Menyimpan `confidence_score`, `diagnosis_summary`, `diagnosis_results`, belum ada field terstruktur `risk_level`, `detected_facts`, `recommendations`, `engine_source`, `engine_version`. | Kolom dan kontrak JSON menyertakan `risk_level`, `detected_facts`, `recommendations`, `engine_source`, `engine_version`, `schema_version` secara eksplisit tanpa menghapus field lama. |
| **Custom URI Handler Windows** | Belum ada argumen `--claim-uri` atau registrasi registry `fixit://` di `fixit_agent.iss`. | `agent/main.py` mendukung `--claim` dan `--claim-uri` dengan validasi format ketat; `agent/installer/fixit_agent.iss` mendaftarkan `HKCU\Software\Classes\fixit` dengan path terkuotasi. |

---

## 3. Potensi Konflik & Mitigasi Risiko

1. **Kompatibilitas Uji & Klien Lama**:
   - Pengujian `cloudApi.test.ts` dan `test_local_diagnosis_sync.py` masih menguji endpoint yang sudah ada (`claim-device` mode browser, `agent-register-anonymous-device`, `agent-submit-result`).
   - **Mitigasi**: Pertahankan seluruh endpoint lama agar kompatibel mundur. `claim-device` mendeteksi mode berdasarkan payload (`device_uuid` + `device_info` untuk Agent-claim vs tanpa `device_uuid` untuk Browser-claim). Endpoint baru Option A (`create-scan`, `submit-telemetry`, `get-scan-status`) memakai envelope `{ success: true, data }` / `{ success: false, error: { code, message } }`.

2. **Paritas Forward Chaining Python vs TypeScript (Deno)**:
   - Setiap perbedaan kecil pembulatan (`round(..., 1)`), pengurutan aturan, atau ambang batas sensor dapat mengubah output.
   - **Mitigasi**: Lakukan port 1:1 seluruh 41 gejala/fakta dan 19 aturan ke `supabase/functions/_shared/diagnosis/` dan tambahkan automated parity test suite yang membandingkan keluaran mesin Python dan TypeScript secara langsung.

3. **Keamanan Custom URI (`fixit://`) & Token**:
   - Skema URI OS rentan terhadap argument injection atau pencurian token bila tidak dibatasi.
   - **Mitigasi**: Token yang masuk via `fixit://claim?token=...` wajib lolos validasi prefiks `fxt_claim_` dan panjang/karakter aman, berumur pendek (5 menit), single-use, di-hash SHA-256 di database, dan tidak pernah diproses dengan `shell=True`.

4. **Status Sensor yang Tidak Tersedia**:
   - Beberapa sensor (suhu CPU pada VM, SMART health tanpa hak admin, baterai pada PC desktop) bernilai `null`.
   - **Mitigasi**: Tidak pernah mengisi angka normal palsu; pertahankan `unsupported_sensors` serta pesan jujur saat `no_match`.

---

## 4. Rencana Implementasi Berurutan

1. **Kontrak & Skema DB**: `docs/telemetry-contract.md` dan migrasi aditif `supabase/migrations/202612110004_option_a_cloud_engine_architecture.sql`.
2. **Mesin Inferensi Cloud**: `supabase/functions/_shared/diagnosis/{types,facts,rules,risk-level,recommendations,forward-chaining}.ts` + uji paritas Python ↔ TypeScript.
3. **Edge Functions Option A**: `create-scan`, `submit-telemetry`, `get-scan-status`, perluasan `claim-device` & `agent-update-job`, serta `supabase/config.toml`.
4. **Python Agent**: Update `agent/sync_client.py`, `agent/main.py`, `agent/installer/fixit_agent.iss` untuk `submit-telemetry`, offline telemetry queue, dan `--claim` / `--claim-uri`.
5. **Frontend Vercel**: Update `src/types/fixit.ts`, `src/services/cloudApi.ts`, `src/components/CloudSyncSection.tsx`, `src/components/DiagnosisResultView.tsx`, dan `src/pages/AgentPage.tsx`.
6. **Pengujian, CI & Laporan Akhir**: Perluas unit/integration/security/parity tests, perbarui `.github/workflows/ci.yml`, verifikasi seluruh checks lokal, lalu tulis `docs/IMPLEMENTATION_REPORT.md`.
