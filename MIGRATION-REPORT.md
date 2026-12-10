# Laporan Migrasi Arsitektur — FixIt Cloud Platform v2.0.0

Dokumen ini mencatat perubahan menyeluruh dari arsitektur hibrida loopback lokal (`127.0.0.1:47200`) menuju **arsitektur cloud penuh berbasis HTTPS + Supabase Job Queue + Realtime**.

---

## 1. Masalah Sebelum Migrasi

1. Website produksi (`https://fixit-ten-orcin.vercel.app`) sebelumnya memanggil `http://127.0.0.1:47200` secara langsung dari browser, yang memicu hambatan *Private Network Access (PNA)*, penolakan CORS, dan ketergantungan pada konfigurasi izin browser pengguna.
2. Agent sebelumnya harus menyalakan server HTTP lokal (`local_server.py` / FastAPI / Uvicorn) di komputer pengguna serta mendukung mode tersembunyi System Tray.
3. Belum tersedia antrean tugas jarak jauh (`diagnosis_jobs`) agar pengguna di website dapat memicu diagnosis langsung pada komputer yang sedang menjalankan Agent dari jaringan manapun.

---

## 2. Ringkasan Transformasi Implementasi

### A. Database & Supabase Edge Functions (`supabase/`)
- **Ditambahkan migrasi:** `supabase/migrations/202612100002_cloud_jobs_and_credentials.sql` (`device_credentials`, `diagnosis_jobs`, kolom presence `is_online`/`heartbeat_timeout_seconds`/`processor_name`/`paired_at`, `diagnoses.job_id`, RPC `claim_next_diagnosis_job` & `expire_stale_jobs_and_devices`, publikasi Realtime `diagnosis_jobs`).
- **Diganti menjadi 8 endpoint cloud workflow + `agent-releases`:**
  - `create-device-pairing`, `agent-pair`, `agent-heartbeat`, `agent-poll-jobs`, `agent-update-job`, `agent-submit-result`, `cancel-diagnosis-job`, `agent-disconnect`, `agent-releases`.
- **Dihapus fungsi lawas:** `device-pair`, `device-register`, `diagnosis-sync`, `device-status`, `device-disconnect`.
- **Diperketat:** `supabase/functions/_shared/cors.ts` & `_shared/supabase.ts` (`verifyDeviceCredential`), plus `_shared/knowledgeBaseCatalog.ts` untuk validasi kode `G01`–`G30`, `T01`–`T14`, `R01`–`R19`.

### B. Local Diagnostic Agent (`agent/`)
- **Dihapus modul HTTP lokal & tray:** `agent/local_server.py`, `agent/fastapi_app.py`, `agent/security.py`, `agent/windows_tray.py`.
- **Diubah menjadi worker terminal terlihat (`console=True`):**
  - `agent/main.py`: banner terminal interaktif, panduan pairing langsung jika belum paired, worker loop heartbeat (20s) + polling job (2,5s) + retry antrean SQLite offline + `Ctrl+C` graceful disconnect (`revoke=false`).
  - `agent/sync_client.py`: klien HTTPS outbound berbasis `httpx` (TLS strict, timeout, pooling, backoff eksponensial, redaksi secret, fallback stdlib TLS).
  - `agent/autostart.py`, `agent/version.py` (`2.0.0`), `agent/requirements.txt` (`psutil==7.2.2`, `httpx==0.28.1`, `pyinstaller==6.22.3`), `agent/build_windows.spec`, `agent/installer/fixit_agent.iss`, `.github/workflows/release-agent.yml`.

### C. Website Frontend & Keamanan (`src/`, `vercel.json`, `.env.example`)
- **Dihapus:** `src/services/agentClient.ts`, `src/services/agentClient.test.ts`, pemanggilan `diagnoseTelemetry` lokal di UI, dan izin `127.0.0.1:47200`/`localhost:47200` pada CSP `vercel.json`.
- **Diperbarui:**
  - `src/lib/supabase.ts` (validasi ketat protokol `https:` pada `getSupabaseConfig` dan `getEdgeFunctionsBaseUrl`).
  - `src/services/cloudApi.ts`, `src/services/realtimeClient.ts`, `src/types/fixit.ts`, `src/services/api.ts`.
  - `src/components/CloudSyncSection.tsx` & `src/pages/AgentPage.tsx`: manajemen perangkat (`Online`/`Offline`/`Dicabut`), formulir **Jalankan Diagnosis pada PC Agent** (opsional kategori & gejala tambahan), **Status Antrean Job Diagnosis** real-time (termasuk tombol **Batalkan** & auto-buka hasil saat selesai), dan panduan terminal Agent.
  - `src/pages/HistoryPage.tsx` & `src/pages/DiagnosisPage.tsx`: label `Agent PC (Cloud)` & pesan error akurat.

---

## 3. Komponen Inti yang Dipertahankan Utuh

- Mesin aturan **Forward Chaining** & **Knowledge Base** deterministik (`R01`–`R19`, `G01`–`G30`, `T01`–`T14`) baik di Python (`agent/` + `backend/app/`) maupun TypeScript (`src/data/knowledgeBase.ts` + `src/engine/forwardChaining.ts`) — **tanpa AI/LLM/ML**.
- Kolektor hardware read-only lintas platform (`agent/collectors/`) beserta perilaku jujur `null` / `unsupported`.
- Antrean offline SQLite (`agent/local_store.py`) dan penyimpanan kredensial Windows Credential Manager (`agent/credentials.py`).
