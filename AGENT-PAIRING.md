# Panduan Pairing, Presence Online/Offline, & Manajemen Perangkat Agent

Dokumen ini menjelaskan alur lengkap penyambungan komputer Windows (`FixIt-Diagnostic-Agent.exe`) ke akun FixIt melalui cloud Supabase.

---

## 1. Alur Pairing Sekali Pakai

1. **Buat Kode di Website (`https://fixit-sistem-pakar-diagnosis.vercel.app/#agent`):**
   - Masuk ke akun Supabase FixIt Anda.
   - Isi **Nama Label Perangkat** opsional (misal `Laptop Kerja Windows 11`) lalu klik **Buat Kode Pairing Cloud**.
   - Edge Function `create-device-pairing` menghasilkan kode 8 karakter alfanumerik (berlaku **10 menit**, sekali pakai) dan menyimpannya ke `public.device_pairings` sebagai hash SHA-256 (+ opsional `FIXIT_TOKEN_PEPPER`).

2. **Jalankan Pairing di Komputer Windows:**
   - **Cara Interaktif (Double-Click `.exe`):**
     Buka `FixIt-Diagnostic-Agent.exe`. Jika belum terpasang, jendela terminal meminta:
     - `URL Supabase Cloud`: masukkan `https://[PROJECT-REF].supabase.co`
     - `Kode Pairing (8 karakter)`: masukkan kode dari website
     - `Nama Perangkat (opsional)`
   - **Cara CLI (PowerShell / CMD):**
     ```powershell
     FixIt-Diagnostic-Agent.exe --pair-cloud AB12CD34 --cloud-url https://[PROJECT-REF].supabase.co
     ```

3. **Pertukaran Kredensial (`agent-pair`):**
   - Agent mengirim metadata perangkat aman (`device_name`, `os_family`, `operating_system`, `os_version`, `architecture`, `hostname`, `processor_name`, `agent_version`) lewat **HTTPS** ke `POST /functions/v1/agent-pair`.
   - Edge Function memvalidasi kode pairing, menandainya telah terpakai (`used_at`), membuat/memperbarui baris di `public.devices`, lalu menyimpan hash `device_token` (`fxt_dev_...`) baru di tabel server-only `public.device_credentials`.
   - Agent menyimpan `device_id`, `device_token`, dan `cloud_api_url` secara aman di **Windows Credential Manager** (`FixItDiagnosticAgent/CloudSync`) — atau file permission `0600` pada Linux/macOS.

---

## 2. Siklus Status `Online`, `Offline`, dan `Dicabut (Revoked)`

- **`Online` (Hijau):**
  Worker terminal Agent aktif dan mengirim `agent-heartbeat` setiap ~20 detik serta polling `agent-poll-jobs` setiap ~2,5 detik. Website menampilkan `Online` selama `device_status = 'active'`, `is_online = true`, dan `last_seen_at` masih berada dalam jendela `heartbeat_timeout_seconds + 5 detik` (~65 detik).
- **`Offline` (Kuning):**
  Terjadi apabila:
  1. Pengguna menekan `Ctrl+C` di jendela terminal Agent (worker mengirim `agent-disconnect` dengan `revoke: false` sehingga `device_status = 'offline'` dan `is_online = false`), atau
  2. Komputer dimatikan / koneksi internet terputus melebihi batas timeout heartbeat.
  Kredensial perangkat **tetap valid**; saat `.exe` dibuka kembali, perangkat otomatis menjadi `Online` tanpa pairing ulang.
- **`Dicabut / Revoked` (Merah):**
  Terjadi apabila pengguna mengklik **Putuskan & Cabut Perangkat** pada website atau menjalankan:
  ```powershell
  FixIt-Diagnostic-Agent.exe --disconnect-cloud
  ```
  Edge Function `agent-disconnect` (`revoke: true`) menandai `device_status = 'revoked'`, `is_online = false`, serta mencabut seluruh baris aktif pada `public.device_credentials` (`revoked_at`). Setiap request lanjutan dari token lama langsung ditolak `401 Unauthorized`.

---

## 3. Memicu Diagnosis dari Website ke PC Agent

1. Pastikan perangkat target berstatus **Online** (atau kirim ke antrean jika **Offline** — job menunggu maksimal **10 menit** untuk dieksekusi begitu Agent dibuka).
2. Pilih perangkat, opsional pilih fokus kategori atau gejala tambahan pengguna (`G01`–`G30`), lalu klik **Minta Diagnosis Agent**.
3. Website membuat baris pada `public.diagnosis_jobs` berstatus `pending`.
4. Agent mengambilnya secara atomik (`claimed`), melapor `running`, memindai sensor read-only + Forward Chaining lokal, dan mengunggah hasil via `agent-submit-result` yang menandai job `completed` dan memunculkan detail hasil otomatis lewat Supabase Realtime.
