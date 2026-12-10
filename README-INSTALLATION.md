# FixIt — Panduan Instalasi, Build Windows EXE, & Sinkronisasi Supabase Cloud

Dokumen ini menjelaskan arsitektur **Local Diagnosis + Supabase Cloud Synchronization + Web Dashboard**, cara membangun file `.exe` & installer Windows, konfigurasi database & Edge Functions Supabase, serta panduan pairing dan pemecahan masalah.

---

## 1. Gambaran Arsitektur Sistem

```text
+--------------------------------------------------+
|          Komputer Pengguna (Windows .exe)        |
|                                                  |
|  Hardware Collector (psutil / CIM / WMI)         |
|                        |                         |
|                        v                         |
|  Fact Processor (Telemetri + Gejala Tambahan)    |
|                        |                         |
|                        v                         |
|  Forward Chaining Engine + Knowledge Base        |
|                        |                         |
|                        v                         |
|  SQLite Antrean Lokal (agent_sync.db)            |
|  [pending -> syncing -> synced | failed]         |
+------------------------+-------------------------+
                         | HTTPS POST /functions/v1/diagnosis-sync
                         | (Bearer <device_token> + X-Idempotency-Key)
                         v
+--------------------------------------------------+
|         Supabase Edge Functions (Deno)           |
|  device-pair | device-register | diagnosis-sync  |
|  device-status | device-disconnect               |
+------------------------+-------------------------+
                         | Service Role (Server-Side Only)
                         v
+--------------------------------------------------+
|     Supabase PostgreSQL + RLS + Realtime         |
|  profiles | devices | device_pairings            |
|  diagnoses | diagnosis_symptoms | diagnosis_results
+------------------------+-------------------------+
                         | Supabase Auth + RLS Queries + Realtime
                         v
+--------------------------------------------------+
|       Website FixIt (React + Vite di Vercel)     |
|  https://fixit-ten-orcin.vercel.app              |
+--------------------------------------------------+
```

- **Local Diagnostic Agent (`.exe`)**: Mengumpulkan telemetri perangkat keras secara baca-saja dan **menjalankan mesin pakar Forward Chaining secara lokal**.
- **Supabase Cloud Backend**: Mengelola akun pengguna (Supabase Auth), penyimpanan terisolasi RLS (PostgreSQL), Edge Functions untuk pairing/sinkronisasi Agent, dan pembaruan dashboard real-time (Supabase Realtime).
- **Website Dashboard (Vercel)**: Menampilkan perangkat terpasang, kode pairing cloud, serta detail hasil diagnosis lengkap tanpa dependensi backend FastAPI.

> **Penting:** FixIt adalah **Sistem Pakar Berbasis Aturan (Rule-Based Expert System — Forward Chaining)** (`R01`–`R19`) dan tidak menggunakan AI/LLM eksternal.

---

## 2. Alur Forward Chaining Lokal & Sensor Tidak Tersedia

1. Mesin inferensi berada di `agent/diagnosis_engine.py` menggunakan basis pengetahuan `backend/app/knowledge_base/data.py` (`KNOWLEDGE_BASE_VERSION = "2026.12.1"`).
2. Fakta telemetri (`T01`–`T14`, `G02`, `G05`, `G06`) dan gejala tambahan pengguna (`G01`–`G30`) dievaluasi secara deterministik (`>= 50.0%` untuk tampil).
3. Sensor yang tidak didukung oleh perangkat keras atau OS dikembalikan sebagai `null` dengan status `unsupported` dan dicatat di `unsupported_sensors` tanpa pernah memalsukan nilai sehat/normal.

---

## 3. Pengaturan Supabase Cloud (Database, RLS, Auth & Edge Functions)

1. **Migrasi Skema Database**:
   Jalankan `supabase db push` atau salin isi `supabase/migrations/202612100001_initial_fixit_schema.sql` ke **Supabase SQL Editor**.
   Skema ini mengaktifkan Row Level Security (`auth.uid() = user_id`), mencabut akses kolom `device_token_hash` & `pairing_code_hash` dari peran publik, memasang trigger pembuat profil `on_auth_user_created`, indeks idempotensi `(device_id, idempotency_key)`, dan menambahkan `diagnoses` serta `devices` ke publikasi `supabase_realtime`.
2. **Atur Secret Edge Functions**:
   ```bash
   supabase secrets set \
     SUPABASE_URL="https://[PROJECT-REF].supabase.co" \
     SUPABASE_SERVICE_ROLE_KEY="[SUPABASE-SERVICE-ROLE-KEY]" \
     FIXIT_ALLOWED_ORIGINS="https://fixit-ten-orcin.vercel.app,http://localhost:3000" \
     FIXIT_TOKEN_PEPPER="[RANDOM-LONG-HEX-SECRET]"
   ```
   **Peringatan Keamanan:** Jangan pernah menaruh `SUPABASE_SERVICE_ROLE_KEY` atau `FIXIT_TOKEN_PEPPER` di Vercel `VITE_*`, kode React, atau executable Windows Agent (`.exe`).
3. **Deploy 6 Edge Functions**:
   ```bash
   supabase functions deploy device-pair --no-verify-jwt
   supabase functions deploy device-register --no-verify-jwt
   supabase functions deploy diagnosis-sync --no-verify-jwt
   supabase functions deploy device-status --no-verify-jwt
   supabase functions deploy device-disconnect --no-verify-jwt
   supabase functions deploy agent-releases --no-verify-jwt
   ```

---

## 4. Build `FixIt-Diagnostic-Agent.exe` & Installer Windows

> **Prasyarat Build:** Mesin Windows 10/11 64-bit dengan Python 3.11+ (direkomendasikan 3.15) dan opsional Inno Setup 6.

1. Siapkan environment & uji sebelum build:
   ```powershell
   python -m venv .venv-agent
   .\.venv-agent\Scripts\Activate.ps1
   pip install --upgrade pip
   pip install -r agent\requirements.txt
   python -m unittest backend\tests\test_diagnosis.py backend\tests\test_agent.py backend\tests\test_local_diagnosis_sync.py -v
   ```
2. Bangun portabel `.exe`:
   ```powershell
   agent\build_windows.bat
   ```
   Output berada di `agent\dist\FixIt-Diagnostic-Agent.exe`.
3. Bangun installer Inno Setup (`FixIt-Diagnostic-Agent-Setup.exe`):
   ```powershell
   "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" agent\installer\fixit_agent.iss
   ```
   *(Catatan: Untuk distribusi publik, tandatangani `FixIt-Diagnostic-Agent.exe` dan `FixIt-Diagnostic-Agent-Setup.exe` menggunakan sertifikat Authenticode melalui `signtool.exe` sebelum dipublikasikan untuk mencegah peringatan Windows SmartScreen.)*

---

## 5. Menghubungkan (Pairing) Agent ke Akun Supabase FixIt

1. Buka website FixIt (`https://fixit-ten-orcin.vercel.app/#agent`).
2. Masuk (*Login*) atau Daftar (*Register*) menggunakan akun Supabase FixIt Anda.
3. Klik **Buat Kode Pairing Cloud** (isi label perangkat opsional, misalnya `Laptop Kerja`). Website akan menghasilkan kode 8 karakter (berlaku 10 menit, sekali pakai) dan perintah siap salin.
4. Di Windows PowerShell / Command Prompt, jalankan perintah pairing dengan URL project Supabase Anda:
   ```powershell
   FixIt-Diagnostic-Agent.exe --pair-cloud AB12CD34 --cloud-url https://[PROJECT-REF].supabase.co
   ```
   *(Anda juga dapat menyimpan `FIXIT_SUPABASE_URL=https://[PROJECT-REF].supabase.co` di environment variable pengguna agar tidak perlu mengulang flag `--cloud-url`.)*
5. Agent menukar kode melalui Edge Function `device-pair` dan menyimpan `device_id` + `device_token` ke **Windows Credential Manager** (`FixItDiagnosticAgent/CloudSync`). Perangkat langsung tampil pada panel **Perangkat Terdaftar**.

---

## 6. Menjalankan Diagnosis Lokal, Mode Offline, & System Tray

- **Jalankan diagnosis lokal 1x + sinkronkan ke Supabase:**
  ```powershell
  FixIt-Diagnostic-Agent.exe --diagnose-now
  FixIt-Diagnostic-Agent.exe --diagnose-now --symptoms G01,G08
  ```
- **Periksa antrean lokal (`agent_sync.db`) & kirim ulang manual:**
  ```powershell
  FixIt-Diagnostic-Agent.exe --sync-status
  FixIt-Diagnostic-Agent.exe --sync-now
  ```
  Jika komputer sedang offline, hasil diagnosis tersimpan aman di `%LOCALAPPDATA%\FixItDiagnosticAgent\agent_sync.db` berstatus `pending`/`failed` dengan *exponential backoff* (`5s → 10s → 20s ... maks 300s`) dan **tidak pernah dihapus otomatis**. Begitu terhubung internet lagi, unggahan menggunakan `X-Idempotency-Key` sehingga bebas duplikasi.
- **Mode latar belakang System Tray & Autostart Windows (HKCU):**
  ```powershell
  FixIt-Diagnostic-Agent.exe --tray
  FixIt-Diagnostic-Agent.exe --install-autostart
  FixIt-Diagnostic-Agent.exe --uninstall-autostart
  ```

---

## 7. Memutus Perangkat & Uninstall Bersih

- Dari Website FixIt: klik **Putuskan Perangkat** pada daftar perangkat terdaftar. Edge Function `device-disconnect` akan menandai status `revoked` dan merotasi hash token sehingga token lama langsung ditolak (`401`).
- Dari Agent CLI:
  ```powershell
  FixIt-Diagnostic-Agent.exe --disconnect-cloud
  FixIt-Diagnostic-Agent.exe --uninstall-autostart
  ```
- Jika diinstal melalui Setup, hapus melalui **Windows Settings → Apps → Installed apps → FixIt Diagnostic Agent → Uninstall**.

---

## 8. Pemecahan Masalah Umum

| Gejala / Pesan | Penyebab | Solusi |
|---|---|---|
| `URL Supabase Cloud belum diisi` | Flag `--cloud-url` / `FIXIT_SUPABASE_URL` belum diberikan saat `--pair-cloud` | Tambahkan `--cloud-url https://[PROJECT-REF].supabase.co` |
| `Kode pairing tidak valid, sudah digunakan, atau kedaluwarsa` | Kode berumur > 10 menit atau sudah dipakai | Buat kode baru pada tab **Agent PC** di website |
| `Token perangkat ditolak atau telah dicabut` (`401`) | Perangkat diputus dari dashboard website | Jalankan `--disconnect-cloud`, buat kode baru, lalu `--pair-cloud` ulang |
| `Diagnosis tersimpan lokal (failed)` | Koneksi internet sedang terputus | Biarkan worker latar belakang mencoba ulang otomatis atau jalankan `--sync-now` saat online |
| `Port 127.0.0.1:47200 sudah digunakan` | Instance Agent lain sedang aktif | Tutup Agent lama lewat System Tray / Task Manager |
