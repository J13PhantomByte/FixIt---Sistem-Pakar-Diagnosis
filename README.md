# FixIt: Sistem Pakar Diagnosis Komputer & Diagnostic Agent

FixIt adalah aplikasi web sistem pakar untuk mendiagnosis permasalahan komputer dan laptop berdasarkan gejala pengguna maupun telemetri perangkat keras langsung dari **FixIt Diagnostic Agent**. Seluruh proses inferensi menggunakan metode **Forward Chaining** berbasis aturan `IF-THEN` di backend Python (bukan chatbot atau AI generatif).

## Arsitektur Sistem

1. **Frontend (`src/` - React + Vite + TypeScript + Tailwind CSS)**
   - Halaman Beranda (`#beranda`), Diagnosis Gejala Manual (`#diagnosis`), Agent PC & Pemantauan Real-Time (`#agent`), Alat Bantu OS (`#alat`), dan Riwayat SQLite (`#riwayat`).
   - Tidak menjalankan logika inferensi diagnosis di sisi klien.
2. **Backend (`backend/app/` - Python + FastAPI + Pydantic)**
   - Menjalankan mesin inferensi `forward_chaining.py` dan pemeta fakta telemetri `telemetry_mapper.py` terhadap basis pengetahuan deklaratif `knowledge_base/data.py` (`R01`-`R19`).
   - Menyediakan endpoint REST `/api/diagnose`, `/api/diagnose/telemetry`, `/api/agent/releases`, dan `/api/history`.
   - `server.ts` meneruskan `/api/*` ke FastAPI (`PYTHON_API_URL`) apabila berjalan, atau memanggil `python -m backend.app.cli_bridge` secara otomatis.
3. **FixIt Diagnostic Agent (`agent/` - Python Lintas-Platform)**
   - Layanan lokal **read-only** yang mengikat secara eksklusif ke `127.0.0.1:47200` (tidak pernah `0.0.0.0`).
   - Memerlukan pairing eksplisit (Kode Pairing 6 karakter + persetujuan `consent_granted == true`), token sesi in-memory, pembatasan percobaan gagal (5x/menit), dan allowlist CORS eksplisit.
   - Mengumpulkan data nyata CPU, RAM, penyimpanan, GPU, baterai, jaringan, dan info OS. Sensor yang tidak didukung OS/perangkat dikembalikan sebagai `null` dengan status `unsupported` tanpa nilai palsu.
   - Menyediakan aliran pemantauan langsung Server-Sent Events (`/api/v1/stream`) setiap 2,5 detik.
4. **Database (`SQLite` lokal + Skema `Supabase PostgreSQL`)**
   - Menyimpan riwayat diagnosis manual maupun telemetri pada `backend/data/fixit.db` dengan parameterized SQL, lengkap dengan skema DDL migrasi `backend/app/models/supabase_schema.sql`.

## Struktur Folder

```text
fixit/
├── agent/                             # FixIt Diagnostic Agent (Windows utama, Linux/macOS siap)
│   ├── collectors/
│   │   ├── base.py                    # Tipe dataclass & klasifikasi ambang batas sensor
│   │   ├── collector.py               # Orkestrator pengumpul metrik + caching aman
│   │   ├── windows.py                 # Kolektor PowerShell CIM read-only (suhu, GPU, baterai, disk)
│   │   ├── linux.py                   # Kolektor /proc & /sys Linux
│   │   └── macos.py                   # Kolektor sysctl & pmset macOS
│   ├── installer/
│   │   └── fixit_agent.iss            # Skrip Inno Setup -> FixIt-Diagnostic-Agent-Setup.exe
│   ├── build_windows.spec             # Konfigurasi PyInstaller -> FixIt-Diagnostic-Agent.exe
│   ├── build_windows.bat              # Skrip build lokal di Windows 10/11
│   ├── fastapi_app.py                 # Aplikasi FastAPI lokal untuk kemasan Windows .exe
│   ├── local_server.py                # Server HTTP/SSE stdlib lokal untuk kompatibilitas lintas env
│   ├── security.py                    # Manajemen pairing code, session token, CORS & rate limit
│   ├── main.py                        # Entry point CLI (--port, --self-check, --pairing-code)
│   └── requirements.txt               # Dependensi Agent (psutil, fastapi, uvicorn, pyinstaller)
├── backend/
│   ├── app/
│   │   ├── api/routes.py              # Endpoint REST FastAPI
│   │   ├── engine/
│   │   │   ├── forward_chaining.py    # Mesin inferensi Forward Chaining
│   │   │   └── telemetry_mapper.py    # Pemetaan telemetri -> fakta gejala & bukti
│   │   ├── knowledge_base/data.py     # Kategori, Gejala (G01-G30, T01-T14), Aturan (R01-R19)
│   │   ├── models/
│   │   │   ├── database.py            # Repositori SQLite & migrasi kolom otomatis
│   │   │   └── supabase_schema.sql    # Skema PostgreSQL Supabase
│   │   ├── schemas/                   # Validasi Pydantic v2 (diagnosis & telemetry)
│   │   ├── services/github_releases.py# Pemeriksa aset resmi GitHub Releases (tanpa tautan palsu)
│   │   └── cli_bridge.py              # Bridge stdlib Python untuk gateway server.ts
│   └── tests/
│       ├── test_diagnosis.py          # Pengujian sistem pakar gejala manual & keamanan
│       └── test_agent.py              # Pengujian Agent, server lokal, telemetri & rilis GitHub
├── .github/workflows/
│   └── release-agent.yml              # GitHub Actions (windows-latest) build & rilis .exe + SHA256
├── src/                               # Antarmuka Web React + Vite + Tailwind
└── server.ts                          # Gateway Express + Vite
```

## Panduan Menjalankan di Windows 10/11 (Tanpa Docker)

Prasyarat yang direkomendasikan:
- **Python 3.15** (atau `>=3.11,<3.16`; seluruh dependensi pada `requirements.txt` telah diselaraskan ke versi dengan wheel biner Windows `cp315`/`abi3` sehingga tidak memerlukan kompilasi Rust/C lokal).
- **Node.js 22 LTS** (atau `>=20.19.0`) & **npm 10+**.

### 1. Menjalankan Website & Backend FixIt
```bat
copy .env.example .env
py -3.15 -m venv .venv
.venv\Scripts\activate
pip install -r backend\requirements.txt
uvicorn backend.app.main:app --reload --host 127.0.0.1 --port 8000
```
Pada terminal kedua:
```bat
npm ci
npm run dev
```
Buka `http://localhost:3000`.

### 2. Menjalankan FixIt Diagnostic Agent dari Sumber Python
Pada terminal terpisah:
```bat
pip install -r agent\requirements.txt
python -m agent.main
```
Perintah pemeriksaan cepat satu kali tanpa menjalankan server:
```bat
python -m agent.main --self-check
```

### 3. Membangun Executable Windows (`.exe`) Secara Lokal atau via GitHub Actions
Karena kompilasi biner Windows PE memerlukan lingkungan Windows, `.exe` dibangun pada sistem Windows menggunakan PyInstaller (`6.22.3`) dan Inno Setup:

1. **Build Lokal di Windows 10/11**:
   ```bat
   agent\build_windows.bat
   ```
   Hasil build:
   - `agent\dist\FixIt-Diagnostic-Agent.exe` (portabel)
   - `agent\installer\Output\FixIt-Diagnostic-Agent-Setup.exe` (installer, jika Inno Setup terpasang)

2. **Rilis Otomatis GitHub Releases**:
   Push perubahan ke repositori `https://github.com/J13PhantomByte/FixIt---Sistem-Pakar-Diagnosis` lalu buat tag rilis:
   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```
   Workflow `.github/workflows/release-agent.yml` akan otomatis menguji kode di **Python 3.15 (`windows-latest`)** dengan `ruff` dan `pytest`, mem-build `FixIt-Diagnostic-Agent.exe` & `FixIt-Diagnostic-Agent-Setup.exe`, membuat `SHA256SUMS.txt`, dan mempublikasikan asetnya ke GitHub Releases.

### 4. Pengujian & Quality Checks
```bash
# Backend & Agent tests + Ruff lint (dengan Python 3.15 + requirements terpasang)
ruff check .
python -m pytest backend/tests/test_diagnosis.py backend/tests/test_agent.py -v

# Alternatif stdlib Python tanpa pytest
python -m unittest backend/tests/test_diagnosis.py backend/tests/test_agent.py -v

# Frontend TypeScript, oxlint, ESLint, Prettier, dan production build
npm run lint
npm run format:check
npm run build
```

## Deployment di Vercel (Multi-Service) & Koneksi Local Diagnostic Agent

Konfigurasi `vercel.json` menggunakan arsitektur **Vercel Multi-Service**:
- `app` (`root: "."`, `framework: "vite"`): melayani antarmuka web SPA (`/`).
- `backend` (`root: "backend"`, `framework: "fastapi"`, `entrypoint: "main.py"`, `runtime: "python"`): melayani endpoint API `/api/*`.
- `agent/` **tidak** dideploy ke Vercel karena merupakan aplikasi utilitas desktop lokal (`127.0.0.1:47200`) yang berjalan di komputer pengguna.

### Cara Kerja Website Vercel + Local Diagnostic Agent
1. Pengguna membuka website FixIt HTTPS di Vercel. Frontend berkomunikasi ke backend produksi melalui path relatif `/api` (`VITE_API_BASE_URL=/api`).
2. Browser di komputer pengguna menghubungi Agent lokal langsung pada `http://127.0.0.1:47200` (server Vercel **tidak pernah** mencoba mengakses `127.0.0.1` pengguna).
3. Browser melakukan preflight **CORS + Private Network Access** (`targetAddressSpace: "loopback"`). Agent memverifikasi header `Host` dan `Origin` sebelum mengizinkan akses.
4. Setelah pengguna memasukkan Kode Pairing 6 karakter dan mencentang persetujuan, website menerima snapshot hardware (`/system-info` & SSE `/api/v1/stream`) lalu mengirimkannya ke `/api/diagnose/telemetry` di backend Vercel untuk dievaluasi oleh mesin **Forward Chaining**.

### Menjalankan & Memverifikasi Agent Lokal untuk Website Vercel
1. **Jalankan Agent** di Windows (melalui `FixIt-Diagnostic-Agent.exe` atau sumber Python):
   ```bat
   python -m agent.main
   ```
   Jika website Vercel Anda menggunakan **custom domain** (di luar pola `fix*.vercel.app`), daftarkan origin-nya saat menjalankan Agent:
   ```bat
   FixIt-Diagnostic-Agent.exe --allowed-origin https://domain-anda.com
   ```
   atau melalui environment variable:
   ```bat
   set FIXIT_AGENT_ALLOWED_ORIGINS=https://domain-anda.com,http://localhost:3000
   python -m agent.main
   ```
2. **Verifikasi Port 47200 & Health Check (PowerShell Windows)**:
   ```powershell
   Test-NetConnection 127.0.0.1 -Port 47200
   Invoke-RestMethod http://127.0.0.1:47200/health
   ```
   Pastikan `TcpTestSucceeded : True` dan endpoint `/health` mengembalikan `"status": "ok"`.

### Troubleshooting Port 47200 & Izin Browser
- **`TcpTestSucceeded : False`**: Agent belum berjalan atau jendela konsolnya sudah ditutup. Jalankan ulang `FixIt-Diagnostic-Agent.exe` atau `python -m agent.main`.
- **Konflik Port 47200**: Jika muncul pesan bahwa port `47200` sudah digunakan, periksa prosesnya via `netstat -ano | findstr :47200` lalu hentikan proses lama atau jalankan pada port alternatif `--port 47201` (untuk pengujian lokal).
- **Browser HTTPS Memblokir Localhost (Chrome/Edge)**: Saat mengakses `http://127.0.0.1:47200` dari halaman HTTPS Vercel, izinkan prompt **Local Network Access / Loopback** pada browser bila muncul. Pastikan origin website Anda diizinkan oleh Agent.
- **Peringatan Windows SmartScreen (Executable Belum Ditandatangani)**: `FixIt-Diagnostic-Agent.exe` yang dibangun dengan PyInstaller belum memiliki sertifikat *code-signing* komersial. Jika Windows Defender SmartScreen menampilkan peringatan *Unknown publisher*, verifikasi hash SHA-256 pada berkas `SHA256SUMS.txt` dari GitHub Releases sebelum memilih *More info → Run anyway*.

### Catatan Produksi Vercel Lainnya
- **Konfigurasi URL Produksi Frontend**: Biarkan `VITE_API_BASE_URL=/api` agar browser selalu memanggil backend multi-service pada domain Vercel yang sama (jangan gunakan URL `localhost` di produksi).
- **Runtime Python**: Pada `vercel.json` Services, nilai `runtime` harus berupa keluarga runtime (`"python"`), sedangkan versi Python untuk `@vercel/python` dipin melalui `backend/.python-version` (`3.14`, versi terbaru yang didukung Vercel; Python 3.15 tetap dipertahankan untuk eksekusi lokal, Diagnostic Agent, dan CI).
- **Persistensi Database**: Sistem berkas serverless Vercel bersifat read-only kecuali `/tmp` (sementara). Di Vercel, SQLite otomatis menggunakan `/tmp/fixit.db` agar fungsi tidak gagal, namun data riwayat akan terhapus saat cold start. Untuk penyimpanan riwayat permanen di produksi, hubungkan PostgreSQL Supabase menggunakan skema `backend/app/models/supabase_schema.sql`.

## Dokumentasi Endpoint API

### Backend Web FixIt (`/api/*`)
| Method | Endpoint | Deskripsi |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Status mesin pakar dan jumlah kategori, gejala, serta aturan |
| `GET` | `/api/categories` | Daftar kategori masalah komputer |
| `GET` | `/api/symptoms?category_id=` | Daftar gejala manual |
| `GET` | `/api/rules/overview` | Ringkasan ID aturan, judul, dan kondisi |
| `POST` | `/api/diagnose` | Inferensi Forward Chaining dari gejala manual |
| `POST` | `/api/diagnose/telemetry` | Pemetaan telemetri perangkat keras -> Forward Chaining + bukti sensor |
| `GET` | `/api/agent/releases` | Status rilis resmi `.exe` dari GitHub Releases API |
| `GET` | `/api/tools?os_family=` | Panduan alat bantu diagnosis resmi per OS |
| `GET` / `DELETE` | `/api/history` & `/api/history/{id}` | Manajemen riwayat diagnosis SQLite |

### FixIt Diagnostic Agent Lokal (`http://127.0.0.1:47200/api/v1/*`)
| Method | Endpoint | Autentikasi | Deskripsi |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/health` | Publik (lokal) | Status kesiapan Agent, versi, OS, dan status pairing |
| `POST` | `/api/v1/pair` | Kode Pairing + Consent | Menghubungkan sesi web dan menerbitkan token sesi in-memory |
| `GET` | `/api/v1/telemetry` | Bearer Token | Mengambil snapshot telemetri terbaru |
| `GET` | `/api/v1/stream` | Bearer / Query Token | Aliran Server-Sent Events (SSE) setiap 2,5 detik |
| `POST` | `/api/v1/scan` | Bearer Token | Memaksa pemindaian sensor terbaru sebelum dikirim ke backend |
| `POST` | `/api/v1/disconnect` | Bearer Token | Memutus sesi dan menghapus token in-memory |

## Aturan Basis Pengetahuan (`R01` - `R19`)

- **Aturan Gejala Manual (`R01` - `R12`)**: RAM berlebih, overheating, kegagalan boot, adapter Wi-Fi, system freeze, BSOD, penyimpanan penuh, degradasi baterai, driver GPU, output audio, berkas sistem rusak, dan konfigurasi IP/DNS.
- **Aturan Telemetri Agent (`R13` - `R19`)**:
  - `R13`: Beban CPU & RAM Tinggi Bersamaan (`T01, G02`)
  - `R14`: Penyimpanan Kritis Disertai Tekanan Memori (`G05, T04`)
  - `R15`: Overheating dan Thermal Throttling CPU (`G06, T13`)
  - `R16`: Kejenuhan Beban Tinggi CPU & Penyimpanan (`T02, T06`)
  - `R17`: Overheating dan Beban Tinggi GPU (`T08, T09`)
  - `R18`: Degradasi Kapasitas Baterai Parah (`T10, T11`)
  - `R19`: Kehilangan Konektivitas dan Adapter Jaringan (`T12, T14`)
