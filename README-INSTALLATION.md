# FixIt — Panduan Instalasi, Build Windows EXE, & Penggunaan Terminal Agent

Dokumen ini menjelaskan arsitektur eksekusi lokal Agent + sinkronisasi cloud Supabase, cara membangun file `FixIt-Diagnostic-Agent.exe` & installer Inno Setup di Windows, serta mode pengoperasian terminal Agent v2.0.0.

---

## 1. Gambaran Alur Eksekusi

```text
+--------------------------------------------------+
|        Browser Pengguna (Vercel HTTPS SPA)       |
|  Auth -> Buat Job Diagnosis -> Realtime Tracker  |
+------------------------+-------------------------+
                         | HTTPS / WSS (@supabase/supabase-js)
                         v
+--------------------------------------------------+
|     Supabase Cloud (PostgreSQL + RLS + Edge)     |
|  diagnosis_jobs (pending -> claimed -> running)  |
|  devices (Online / Offline / Revoked)            |
+------------------------^-------------------------+
                         | Outbound HTTPS Only (httpx TLS)
                         | Heartbeat 20s | Poll Job 2.5s
+------------------------+-------------------------+
|    FixIt-Diagnostic-Agent.exe (Terminal Aktif)   |
|  1. Klaim job via agent-poll-jobs                |
|  2. Kumpulkan telemetri read-only                |
|  3. Jalankan Forward Chaining lokal (R01-R19)    |
|  4. Simpan antrean SQLite (agent_sync.db)        |
|  5. Unggah hasil via agent-submit-result         |
+--------------------------------------------------+
```

- Tidak ada port lokal (`47200`), tidak ada server HTTP lokal, dan tidak diperlukan izin akses jaringan lokal browser.
- Jendela terminal Agent **selalu terlihat** saat berjalan agar pengguna dapat melihat status koneksi, heartbeat, job aktif, eksekusi Forward Chaining, serta menghentikan Agent kapan saja dengan `Ctrl+C`.

---

## 2. Prasyarat & Build Windows `.exe`

> **Prasyarat Build Windows:** Windows 10 atau Windows 11 (64-bit), Python 3.11+ (direkomendasikan 3.15), dan opsional Inno Setup 6 (`ISCC.exe`).

1. **Instalasi dependensi dan pengujian unit sebelum build:**
   ```powershell
   python -m venv .venv-agent
   .\.venv-agent\Scripts\Activate.ps1
   pip install --upgrade pip
   pip install -r agent\requirements.txt
   python -m unittest backend\tests\test_diagnosis.py backend\tests\test_agent.py backend\tests\test_local_diagnosis_sync.py -v
   ```
2. **Build executable portabel (`console=True`):**
   ```powershell
   agent\build_windows.bat
   ```
   Hasil build berada di `agent\dist\FixIt-Diagnostic-Agent.exe` dan otomatis terverifikasi dengan `--self-check`.
3. **Build installer Windows (opsional dengan Inno Setup 6):**
   ```powershell
   "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" agent\installer\fixit_agent.iss
   ```
   Output installer berada di `agent\installer\output\FixIt-Diagnostic-Agent-Setup.exe`.
   *(Untuk distribusi publik, tandatangani kedua biner dengan sertifikat Authenticode melalui `signtool.exe` guna meminimalkan peringatan Windows SmartScreen.)*

*(Catatan: Untuk pengguna Linux/macOS, Agent dapat dijalankan langsung dari kode sumber melalui `python3 -m agent.main`.)*

---

## 3. Cara Menjalankan & Menggunakan Agent

1. **Menjalankan langsung (double-click `FixIt-Diagnostic-Agent.exe` atau `python3 -m agent.main`):**
   - Jika perangkat belum dipasangkan, terminal menampilkan panduan interaktif untuk memasukkan **URL Supabase Cloud** dan **Kode Pairing 8 karakter** dari dashboard website.
   - Setelah terhubung, terminal menampilkan:
     ```text
     [INIT] FixIt Diagnostic Agent v2.0.0 starting...
     [OK] Loaded Knowledge Base v2026.12.1 (19 rules, 41 symptoms)
     [DEVICE] Hostname: ... | OS: Windows 11
     [CLOUD] Connected · Online · Polling diagnosis jobs every 2.5s (Press Ctrl+C to stop)
     ```
2. **Mode CLI yang tersedia:**
   - `--self-check` : Membaca telemetri perangkat keras read-only 1x dan mencetak JSON lalu keluar.
   - `--pair-cloud <KODE> --cloud-url https://<PROJECT-REF>.supabase.co [--device-name "..."]` : Pairing non-interaktif lewat CLI.
   - `--diagnose-now [--symptoms G01,G08]` : Menjalankan Forward Chaining lokal 1x, menyimpan ke `agent_sync.db`, dan mencoba sinkronisasi segera ke cloud.
   - `--sync-status` : Menampilkan status pairing lokal dan ringkasan antrean `agent_sync.db`.
   - `--sync-now` : Mengirim ulang seluruh catatan `pending`/`failed` pada `agent_sync.db`.
   - `--poll-interval 2.5` & `--heartbeat-interval 20.0` : Menyesuaikan interval worker.
   - `--install-autostart` / `--uninstall-autostart` : Mengaktifkan atau menghapus startup otomatis Windows (HKCU Run) dengan jendela terminal tetap terlihat.
   - `--disconnect-cloud` : Mencabut kredensial perangkat di cloud (`revoke=true`) dan menghapus kredensial lokal dari Windows Credential Manager.
3. **Menutup Agent dengan bersih (`Ctrl+C`):**
   - Worker akan mengirimkan sinyal `agent-disconnect` (`revoke=false`) sehingga status di dashboard website segera berubah menjadi **Offline** tanpa menghapus pairing perangkat. Saat `.exe` dibuka lagi, perangkat langsung kembali **Online**.

---

## 4. Mode Offline & Antrean SQLite (`agent_sync.db`)

- Apabila koneksi internet terputus saat mengunggah hasil diagnosis, catatan disimpan aman di `%LOCALAPPDATA%\FixItDiagnosticAgent\agent_sync.db` (Windows) atau `~/.fixit-agent/agent_sync.db` (Linux/macOS).
- Retry menggunakan *exponential backoff* (`5s`, `10s`, `20s`, ..., maks `300s`) dan **tidak pernah menghapus** catatan yang belum tersinkron.
- Unggahan ulang memakai header `X-Idempotency-Key` dan `diagnosis_id` UUID yang sama sehingga bebas duplikasi di PostgreSQL.
