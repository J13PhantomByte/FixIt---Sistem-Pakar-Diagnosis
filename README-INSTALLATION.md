# FixIt — Panduan Instalasi, Build Windows EXE, & Sinkronisasi Cloud

Dokumen ini menjelaskan arsitektur **Local Diagnosis + Cloud Synchronization + Web Dashboard**, cara membangun file `.exe` & installer Windows, konfigurasi database cloud (Supabase PostgreSQL), serta panduan instalasi dan pemecahan masalah bagi pengguna maupun pengelola.

---

## 1. Gambaran Arsitektur Sistem

FixIt terdiri dari tiga komponen terpisah yang berkomunikasi secara aman:

```text
+------------------------------------------+
|     Komputer Pengguna (Windows .exe)     |
|                                          |
|  Hardware Collector (psutil/WMI/CLI)     |
|                 |                        |
|                 v                        |
|  Fact Processor (Telemetry + Gejala)     |
|                 |                        |
|                 v                        |
|  Forward Chaining Engine + Knowledge Base|
|                 |                        |
|                 v                        |
|  SQLite Lokal (agent_sync.db)            |
|  [pending -> syncing -> synced | failed] |
+-----------------+------------------------+
                  |  HTTPS POST /api/v1/diagnoses
                  |  (Bearer device_token + X-Idempotency-Key)
                  v
+------------------------------------------+
|     Cloud Backend (FastAPI / Vercel)     |
|  - Autentikasi Akun Pengguna             |
|  - Pairing & Kepemilikan Perangkat       |
|  - Validasi & Penyimpanan Idempotent     |
+-----------------+------------------------+
                  |
                  v
+------------------------------------------+
|    Database Cloud (Supabase/PostgreSQL)  |
|  users | devices | diagnoses |           |
|  diagnosis_symptoms | diagnosis_results  |
+-----------------+------------------------+
                  |  HTTPS REST + Realtime / Polling
                  v
+------------------------------------------+
|       Website FixIt (React + Vite)       |
|  https://fixit-ten-orcin.vercel.app      |
|  - Dashboard Perangkat & Riwayat Cloud   |
+------------------------------------------+
```

- **Local Diagnostic Agent (`.exe`)**: Mengumpulkan telemetri perangkat keras secara baca-saja, menggabungkannya dengan gejala opsional, dan **menjalankan mesin pakar Forward Chaining secara lokal**.
- **Cloud Backend (FastAPI)**: Mengelola akun pengguna, kode pairing perangkat, verifikasi token perangkat, dan penyimpanan hasil diagnosis dari Agent secara idempotent (tanpa menjalankan ulang Forward Chaining pada hasil kiriman Agent).
- **Website Dashboard (React + Vite)**: Menampilkan perangkat terpasang, status sinkronisasi, dan detail hasil diagnosis cloud secara otomatis.

> **Penting:** FixIt tetap merupakan **Sistem Pakar Berbasis Aturan (Rule-Based Expert System — Forward Chaining)** dan tidak menggunakan AI/LLM eksternal.

---

## 2. Mengapa Website Tidak Bergantung pada Akses `127.0.0.1:47200`?

Pada arsitektur sebelumnya, browser harus menghubungi `http://127.0.0.1:47200` secara langsung dari halaman HTTPS Vercel (`Private Network Access` / izin Local Network browser / CORS loopback), yang sering diblokir oleh kebijakan keamanan browser modern atau memerlukan jendela Agent terbuka terus-menerus.

Pada arsitektur **Local Diagnosis + Cloud Synchronization**:
1. Agent Windows mengirim hasil diagnosis **keluar via HTTPS** (`POST /api/v1/diagnoses`) ke backend cloud FixIt.
2. Koneksi keluar dari aplikasi desktop tidak terkena aturan CORS browser maupun pemblokiran *Private Network Access*.
3. Website FixIt cukup mengambil data dari backend cloud (`GET /api/v1/diagnoses`), sehingga hasil diagnosis tetap tampil di browser mana pun (termasuk HP atau laptop lain) tanpa memerlukan akses langsung ke `127.0.0.1:47200`.

*(Mode pemantauan langsung `127.0.0.1:47200` tetap dipertahankan sebagai fitur opsional untuk live telemetry lokal).*

---

## 3. Alur Forward Chaining Lokal & Basis Pengetahuan di Agent

Mesin inferensi berada di `agent/diagnosis_engine.py` dan memuat basis pengetahuan deklaratif (`backend/app/knowledge_base/data.py`, saat ini `KNOWLEDGE_BASE_VERSION = "2026.12.1"`):
1. Fakta telemetri (`T01`–`T14`, `G02`, `G05`, `G06`) dan gejala tambahan pengguna (`G01`–`G30`) dimasukkan ke *Working Memory*.
2. Setiap aturan `R01`–`R19` dievaluasi secara deterministik:
   - `Tingkat Kecocokan (%) = (Kondisi Terpenuhi / Total Kondisi Aturan) × 100%`
   - Ambang batas tampil: `>= 50.0%`.
3. Agent menghasilkan `diagnosis_id` (UUID v4 unik sekaligus `idempotency_key`), `agent_version`, `knowledge_base_version`, `matched_rules`, `evidence`, `solutions`, dan `inference_trace`.

---

## 4. Pengumpulan Telemetri Perangkat Keras & Penanganan Sensor Tidak Tersedia

Kolektor baca-saja (`agent/collectors/windows.py` dan `agent/fact_processor.py`) membaca CPU, RAM, disk, GPU, baterai, jaringan, serta info OS:
- Sensor yang tidak didukung atau tidak dapat dibaca oleh OS/perangkat keras dikembalikan sebagai `null` (`None`) dengan status eksplisit `unsupported`.
- `agent/fact_processor.py` mencatat sensor tersebut ke daftar `unsupported_sensors` dan **tidak pernah memalsukan angka** atau menganggap sensor yang hilang sebagai kondisi "normal".
- Pengguna dapat menambahkan kode gejala manual (mis. `--symptoms G01,G08`) pada perintah diagnosis lokal bila diperlukan.

---

## 5. Pengaturan Database Cloud (Supabase / PostgreSQL & SQLite)

### A. Untuk Pengujian Lokal / Preview (`SQLite`)
Backend FastAPI (`backend/app/models/cloud_repository.py`) secara otomatis membuat seluruh tabel di `FIXIT_SQLITE_PATH` (`./backend/data/fixit.db`) tanpa konfigurasi tambahan.

### B. Untuk Produksi Permanen (`Supabase PostgreSQL`)
1. Buka proyek **Supabase** → **SQL Editor**.
2. Jalankan file migrasi lengkap:
   - `backend/app/models/supabase_schema.sql` (atau migrasi inkremental `backend/app/models/migrations/002_cloud_sync.sql`).
3. Skema tersebut membuat tabel dengan relasi foreign key, indeks performa, constraint idempotensi `UNIQUE (device_id, idempotency_key)`, dan kebijakan **Row Level Security (RLS)**:
   - `public.users`
   - `public.user_sessions`
   - `public.devices`
   - `public.device_pairing_codes`
   - `public.diagnoses` (terdaftar ke publikasi `supabase_realtime`)
   - `public.diagnosis_symptoms`
   - `public.diagnosis_results`
4. **Keamanan Kunci:** Jangan pernah menaruh `SUPABASE_SERVICE_ROLE_KEY` di frontend (`VITE_*`) maupun di dalam file `.exe` Agent. Frontend hanya boleh memakai `VITE_SUPABASE_URL` dan `VITE_SUPABASE_ANON_KEY` (public anon key) untuk mendengarkan kanal *Realtime*, sementara autentikasi pengguna dan penulisan database diproses oleh backend FastAPI.

---

## 6. Variabel Lingkungan (`.env`)

Salin `.env.example` menjadi `.env` lalu sesuaikan:

```env
# Backend FastAPI
FIXIT_ENV=production
FIXIT_SQLITE_PATH=./backend/data/fixit.db
# Opsional untuk PostgreSQL Supabase:
# DATABASE_URL=postgresql://postgres:[PASSWORD]@db.[PROJECT-REF].supabase.co:5432/postgres
FIXIT_ALLOWED_ORIGINS=https://fixit-ten-orcin.vercel.app

# Frontend (Vite)
VITE_API_BASE_URL=/api
# Opsional untuk Supabase Realtime WebSocket (otomatis fallback polling 5s jika kosong):
# VITE_SUPABASE_URL=https://[PROJECT-REF].supabase.co
# VITE_SUPABASE_ANON_KEY=

# Local Agent
FIXIT_AGENT_PORT=47200
# FIXIT_CLOUD_API_URL=https://fixit-ten-orcin.vercel.app
```

---

## 7. Cara Build `FixIt-Diagnostic-Agent.exe` di Windows (PyInstaller)

> **Catatan Lingkungan:** Build `.exe` Windows wajib dijalankan pada mesin **Windows 10/11 64-bit** (atau runner GitHub Actions `windows-latest`).

1. Pastikan Python 3.11+ (atau 3.14/3.15) terpasang di Windows bersama `pip`.
2. Masuk ke root repositori lalu buat virtual environment dan pasang dependensi Agent:
   ```powershell
   python -m venv .venv-agent
   .\.venv-agent\Scripts\Activate.ps1
   pip install --upgrade pip
   pip install -r agent\requirements.txt
   ```
3. Jalankan build PyInstaller menggunakan spec resmi (`agent/build_windows.spec`, yang sudah membundel `agent`, `backend.app.knowledge_base`, dan `backend.app.engine`):
   ```powershell
   pyinstaller --noconfirm --clean agent\build_windows.spec
   ```
   Atau cukup jalankan skrip batch:
   ```powershell
   agent\build_windows.bat
   ```
4. Output portabel berada di:
   ```text
   agent\dist\FixIt-Diagnostic-Agent.exe
   ```

---

## 8. Cara Build Installer Windows (`FixIt-Diagnostic-Agent-Setup.exe`) dengan Inno Setup

1. Unduh dan pasang **Inno Setup 6** di Windows (`https://jrsoftware.org/isinfo.php`).
2. Pastikan `agent\dist\FixIt-Diagnostic-Agent.exe` sudah selesai dibangun pada Langkah 7.
3. Jalankan compiler Inno Setup:
   ```powershell
   "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" agent\installer\fixit_agent.iss
   ```
4. Installer akan dihasilkan di:
   ```text
   agent\dist\FixIt-Diagnostic-Agent-Setup.exe
   ```
   Installer ini berjalan dengan hak minimum (`PrivilegesRequired=lowest`, tanpa meminta UAC Administrator), menyediakan opsi *Start Menu*, *Desktop Icon*, serta opsi opsional *Start with Windows* (`HKCU\...\Run`).

---

## 9. Catatan Code Signing (Windows SmartScreen)

- File `.exe` dan installer yang belum ditandatangani (*unsigned*) dengan sertifikat Authenticode dapat memicu peringatan **Windows Protected Your PC (SmartScreen)** saat pertama kali dijalankan.
- Untuk distribusi publik atau perusahaan:
  1. Tandatangani `agent\dist\FixIt-Diagnostic-Agent.exe` terlebih dahulu menggunakan `signtool.exe` (dengan sertifikat EV/OV Code Signing & timestamp RFC 3161).
  2. Baru kompilasi `agent\installer\fixit_agent.iss`, lalu tandatangani pula `agent\dist\FixIt-Diagnostic-Agent-Setup.exe`.

---

## 10. Instalasi FixIt Diagnostic Agent di Windows (Pengguna Akhir)

1. Unduh `FixIt-Diagnostic-Agent-Setup.exe` (disarankan) atau `FixIt-Diagnostic-Agent.exe` (portabel) dari halaman **GitHub Releases** resmi pada tab **Agent PC** di website FixIt.
2. Jalankan `FixIt-Diagnostic-Agent-Setup.exe` dan ikuti wizard instalasi ke `%LOCALAPPDATA%\Programs\FixItDiagnosticAgent`.
3. *(Opsional)* Centang **Jalankan FixIt Diagnostic Agent otomatis saat Windows dimulai** jika ingin pemantauan/sinkronisasi latar belakang aktif saat login Windows.

---

## 11. Menghubungkan (Pairing) Agent ke Akun Website FixIt

1. Buka website FixIt (`https://fixit-ten-orcin.vercel.app/#agent`).
2. Masuk (*Login*) atau Daftar (*Register*) akun FixIt pada panel **Dashboard Perangkat & Riwayat Cloud FixIt**.
3. Klik **Buat Kode Pairing Cloud** (opsional isi nama perangkat, misalnya `Laptop Kerja`). Website akan menampilkan kode 8 karakter (berlaku 10 menit) serta perintah PowerShell siap salin.
4. Di komputer Windows target, buka PowerShell / Command Prompt lalu jalankan perintah yang ditampilkan:
   ```powershell
   FixIt-Diagnostic-Agent.exe --pair-cloud AB12CD34 --cloud-url https://fixit-ten-orcin.vercel.app
   ```
5. Agent akan menukar kode pairing secara aman dan menyimpan `device_id` + `device_token` ke **Windows Credential Manager** (`FixItDiagnosticAgent/CloudSync`). Perangkat langsung muncul pada daftar **Perangkat Terdaftar** di website.

---

## 12. Menjalankan Diagnosis Lokal & Melihat Hasil di Website

1. Untuk menjalankan satu kali diagnosis lokal dan langsung mengirim hasilnya ke cloud:
   ```powershell
   FixIt-Diagnostic-Agent.exe --diagnose-now
   ```
   Atau sertakan gejala tambahan pengguna:
   ```powershell
   FixIt-Diagnostic-Agent.exe --diagnose-now --symptoms G01,G08
   ```
2. Atau jalankan Agent dalam mode latar belakang / tray:
   ```powershell
   FixIt-Diagnostic-Agent.exe --tray
   ```
   Klik kanan ikon tray FixIt → **Jalankan Diagnosis Lokal Sekarang**.
3. Buka website FixIt (`#agent` atau tab `#riwayat` → **Riwayat Cloud Agent**). Hasil diagnosis akan muncul otomatis lengkap dengan daftar penyebab, persentase kecocokan aturan Forward Chaining, rekomendasi bertahap, bukti telemetri, dan versi Knowledge Base.

---

## 13. Mode Offline & Mekanisme Retry Otomatis

Jika komputer sedang **tidak terhubung internet** saat diagnosis dijalankan:
1. Agent tetap mengeksekusi **Forward Chaining** secara penuh menggunakan Knowledge Base lokal.
2. Hasil disimpan di SQLite lokal:
   - Windows: `%LOCALAPPDATA%\FixItDiagnosticAgent\agent_sync.db`
   - Linux/macOS: `~/.fixit-agent/agent_sync.db`
3. Status awal adalah `pending`. Bila gagal dikirim karena jaringan terputus, status dicatat `failed` dengan `retry_count`, `last_error`, dan jadwal `next_retry_at` (*exponential backoff*: `5s → 10s → 20s → 40s ... maks 300s`).
4. **Data yang belum tersinkronisasi tidak akan pernah dihapus otomatis.**
5. Begitu koneksi internet kembali aktif, worker latar belakang (atau perintah `--sync-now`) mengirim ulang antrean dengan `X-Idempotency-Key` (UUID diagnosis), sehingga tidak akan terjadi duplikasi data di server meskipun request terkirim dua kali.

Untuk memeriksa antrean lokal kapan saja:
```powershell
FixIt-Diagnostic-Agent.exe --sync-status
```

---

## 14. Startup Otomatis Windows & System Tray (Opsional)

- **Menjalankan dengan System Tray:**
  `FixIt-Diagnostic-Agent.exe --tray`
  Menyediakan menu klik kanan: *Buka Dashboard Cloud FixIt*, *Jalankan Diagnosis Lokal Sekarang*, *Sinkronkan Antrean Cloud*, dan *Keluar*.
- **Mengaktifkan / Menonaktifkan Startup Windows (HKCU Registry, tanpa hak Admin):**
  ```powershell
  FixIt-Diagnostic-Agent.exe --install-autostart
  FixIt-Diagnostic-Agent.exe --uninstall-autostart
  ```

---

## 15. Uninstall Bersih

1. Jika diinstal via Setup, buka **Windows Settings → Apps → Installed apps → FixIt Diagnostic Agent → Uninstall** (atau jalankan **Uninstall FixIt Diagnostic Agent** di Start Menu).
   Uninstaller otomatis menghapus entri Registry startup HKCU dan direktori data `%LOCALAPPDATA%\FixItDiagnosticAgent`.
2. Untuk memutus perangkat dari akun cloud dan menghapus token lokal sebelum menghapus file portabel:
   ```powershell
   FixIt-Diagnostic-Agent.exe --disconnect-cloud
   FixIt-Diagnostic-Agent.exe --uninstall-autostart
   ```
   Anda juga dapat mengklik **Putuskan Perangkat** pada dashboard website untuk mencabut akses token secara instan.

---

## 16. Pemecahan Masalah (Troubleshooting)

| Gejala / Pesan | Penyebab Umum | Solusi |
|---|---|---|
| `Kode pairing tidak valid, sudah digunakan, atau kedaluwarsa` | Kode berumur > 10 menit atau sudah dipakai 1x | Klik **Buat Kode Pairing Cloud** baru di website dan jalankan `--pair-cloud` ulang |
| `Token perangkat ditolak atau telah dicabut` (HTTP 401) | Perangkat diputus dari dashboard web | Jalankan `--disconnect-cloud` lalu pairing ulang dengan kode baru |
| `Diagnosis tersimpan lokal (failed)` | Internet mati atau backend cloud tidak terjangkau | Biarkan worker retry otomatis saat online, atau jalankan `--sync-now` |
| `URL backend cloud harus menggunakan HTTPS` | Memasukkan `http://` untuk domain non-localhost | Gunakan `https://fixit-ten-orcin.vercel.app` |
| `Port 127.0.0.1:47200 sudah digunakan` | Instance Agent lain masih berjalan | Tutup Agent lama lewat System Tray / Task Manager sebelum membuka ulang |

---

## 17. Ringkasan Arsitektur Keamanan

- **Pembacaan Read-Only:** Agent tidak memodifikasi file pengguna, tidak mengubah konfigurasi sistem, dan tidak mengumpulkan password/cookie browser.
- **Autentikasi & Kriptografi:** Kata sandi pengguna di-hash dengan `scrypt` + *random salt* 16-byte; token sesi pengguna, kode pairing, dan `device_token` disimpan hanya sebagai hash SHA-256 di basis data server.
- **Penyimpanan Kredensial Lokal:** Token perangkat pada Windows disimpan di **Windows Credential Manager** (bukan plaintext di kode sumber).
- **Kepemilikan Sisi Server & RLS:** Backend memvalidasi `device_id` dan `user_id` di server (mengabaikan spoofing ID dari klien) serta menegakkan *Row Level Security* di Supabase.
- **Zero Service-Role Exposure:** Kunci service-role database tidak pernah dimasukkan ke bundle React/Vite maupun `.exe` Agent.

---

## 18. Checklist Pengujian & Verifikasi

- **Terverifikasi di Sandbox Linux (Python 3.11 + Node 22):**
  - Mesin Forward Chaining & Knowledge Base (`backend/tests/test_diagnosis.py`, `backend/tests/test_local_diagnosis_sync.py`)
  - Agent lokal & HTTP endpoints (`backend/tests/test_agent.py`)
  - Offline diagnosis → SQLite retry queue → reconnect → idempotent cloud sync → isolasi antar pengguna → pencabutan token (`backend/tests/test_local_diagnosis_sync.py`)
  - Unit test klien Cloud & polling fallback frontend (`src/services/cloudApi.test.ts`, `src/services/agentClient.test.ts`)
  - Build produksi Vite (`npm run build`), TypeScript/ESLint/Oxlint (`npm run lint`), dan Prettier (`npm run format:check`)
- **Wajib Diverifikasi di Windows Target / GitHub Actions `windows-latest`:**
  - Kompilasi `FixIt-Diagnostic-Agent.exe` melalui `pyinstaller agent\build_windows.spec`
  - Kompilasi installer melalui Inno Setup `ISCC.exe agent\installer\fixit_agent.iss`
  - Uji coba interaktif System Tray (`--tray`), Windows Credential Manager (`CredWriteW`/`CredReadW`), dan HKCU Autostart (`--install-autostart`) di Windows 10/11.
