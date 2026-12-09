# FixIt: Sistem Pakar Diagnosis Komputer Berbasis Aturan (Rule-Based Expert System)

FixIt adalah aplikasi web sistem pakar untuk mendiagnosis permasalahan komputer dan laptop berdasarkan gejala yang dialami pengguna. Seluruh proses inferensi menggunakan metode **Forward Chaining** dengan basis pengetahuan aturan `IF-THEN` di backend Python (bukan chatbot atau AI generatif).

## Arsitektur Sistem

Aplikasi dipisahkan menjadi tiga lapisan utama:

1. **Frontend (`src/` - React + Vite + TypeScript + Tailwind CSS)**
   - Menangani antarmuka pengguna, pemilihan kategori dan gejala, validasi awal, tampilan hasil diagnosis, panduan alat bantu per sistem operasi, dan riwayat diagnosis.
   - Tidak pernah menjalankan logika inferensi diagnosis di sisi klien.
2. **Backend (`backend/app/` - Python + FastAPI + Pydantic)**
   - Menjalankan mesin inferensi `forward_chaining.py` terhadap basis pengetahuan deklaratif `knowledge_base/data.py`.
   - Menyediakan endpoint REST API tervalidasi Pydantic, pembatasan ukuran request, rate limiting, dan penanganan error aman.
   - `server.ts` bertindak sebagai gateway preview terpadu: meneruskan request `/api/*` ke FastAPI (`PYTHON_API_URL`) apabila berjalan, atau memanggil modul Python `backend/app/cli_bridge.py` secara langsung.
3. **Database (`SQLite` lokal + Skema `Supabase PostgreSQL`)**
   - Pengembangan awal memakai SQLite (`backend/data/fixit.db`) dengan parameterized SQL.
   - Kontrak abstrak `DiagnosisRepository` dan berkas `backend/app/models/supabase_schema.sql` disiapkan untuk migrasi ke Supabase PostgreSQL.

## Struktur Folder

```text
fixit/
├── backend/
│   ├── app/
│   │   ├── api/
│   │   │   └── routes.py              # Endpoint REST FastAPI
│   │   ├── engine/
│   │   │   └── forward_chaining.py    # Mesin inferensi Forward Chaining (tanpa eval/exec)
│   │   ├── knowledge_base/
│   │   │   └── data.py                # Basis pengetahuan deklaratif (Kategori, Gejala, Aturan, Alat OS)
│   │   ├── models/
│   │   │   ├── database.py            # Repositori SQLite berparameter & abstraksi DB
│   │   │   └── supabase_schema.sql    # Skema DDL siap migrasi ke Supabase PostgreSQL
│   │   ├── schemas/
│   │   │   └── diagnosis.py           # Skema validasi Pydantic v2
│   │   ├── cli_bridge.py              # Bridge stdlib Python untuk eksekusi mesin langsung
│   │   ├── config.py                  # Konfigurasi environment variables
│   │   └── main.py                    # Entry point FastAPI + CORS + Rate Limiter
│   ├── tests/
│   │   └── test_diagnosis.py          # 11 skenario pengujian fungsional & keamanan
│   └── requirements.txt
├── src/
│   ├── components/
│   │   ├── DiagnosisResultView.tsx    # Tampilan hasil diagnosis, alasan, rumus, dan jejak inferensi
│   │   ├── ForwardChainingDiagram.tsx # Skema interaktif alur IF-THEN di halaman beranda
│   │   └── Navbar.tsx                 # Navigasi 3-zona + menu mobile aksesibel
│   ├── hooks/
│   │   └── useOsDetection.ts          # Deteksi OS klien (Windows/macOS/Linux) dengan fallback manual
│   ├── pages/
│   │   ├── DiagnosisPage.tsx          # Halaman pemilihan kategori & gejala + validasi
│   │   ├── HistoryPage.tsx            # Halaman riwayat diagnosis SQLite
│   │   ├── LandingPage.tsx            # Halaman beranda & alur kerja sistem
│   │   └── ToolsPage.tsx              # Panduan alat bantu diagnosis resmi per OS
│   ├── services/
│   │   └── api.ts                     # Klien HTTP aman dengan timeout & validasi URL HTTPS
│   ├── types/
│   │   └── fixit.ts                   # Definisi tipe TypeScript
│   ├── App.tsx
│   └── index.css
├── server.ts                          # Server gateway Express + Vite
├── .env.example
├── DESIGN.md
└── package.json
```

## Panduan Instalasi & Menjalankan di Windows 10 (Tanpa Docker)

Prasyarat:
- Python 3.10 atau lebih baru (`python --version`)
- Node.js 18 atau lebih baru (`node --version`)

### 1. Siapkan Konfigurasi Environment
Salin file `.env.example` menjadi `.env`:
```bat
copy .env.example .env
```

### 2. Menjalankan Backend Python (FastAPI)
Buka terminal Command Prompt atau PowerShell di folder root proyek:
```bat
python -m venv .venv
.venv\Scripts\activate
pip install -r backend\requirements.txt
uvicorn backend.app.main:app --reload --host 127.0.0.1 --port 8000
```
API FastAPI akan aktif di `http://127.0.0.1:8000` (dokumentasi interaktif mode development: `http://127.0.0.1:8000/docs`).

### 3. Menjalankan Frontend (React + Vite)
Buka terminal kedua di folder root proyek:
```bat
npm install
npm run dev
```
Buka browser Google Chrome ke `http://localhost:3000`.
Gateway `server.ts` akan meneruskan permintaan `/api/*` ke FastAPI (`PYTHON_API_URL=http://127.0.0.1:8000`), atau secara otomatis menggunakan `python -m backend.app.cli_bridge` apabila server FastAPI terpisah belum dijalankan.

### 4. Menjalankan Pengujian Backend
```bat
python -m unittest backend/tests/test_diagnosis.py -v
```
Atau menggunakan pytest:
```bat
pytest backend/tests/test_diagnosis.py -v
```

## Dokumentasi API

| Method | Endpoint | Deskripsi |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Status mesin pakar dan jumlah kategori, gejala, serta aturan |
| `GET` | `/api/categories` | Daftar seluruh kategori masalah komputer |
| `GET` | `/api/symptoms?category_id=` | Daftar gejala (opsional filter berdasarkan `category_id`) |
| `GET` | `/api/rules/overview` | Ringkasan ID aturan, judul, dan kondisi pada basis pengetahuan |
| `POST` | `/api/diagnose` | Menjalankan inferensi Forward Chaining (`symptom_ids`, `category_id`, `save_history`) |
| `GET` | `/api/tools?os_family=` | Daftar alat bantu diagnosis resmi (`windows`, `macos`, atau `linux`) |
| `GET` | `/api/history?limit=30` | Daftar ringkasan riwayat diagnosis dari SQLite |
| `GET` | `/api/history/{id}` | Detail lengkap satu riwayat diagnosis |
| `DELETE` | `/api/history/{id}` | Menghapus satu entri riwayat diagnosis |

## Dokumentasi Basis Pengetahuan & Metode Forward Chaining

- **Rumus Tingkat Kecocokan**:
  `Tingkat Kecocokan = (Jumlah Kondisi Terpenuhi / Total Kondisi Aturan) x 100%`
  Nilai ini merupakan ukuran deterministik pemenuhan syarat aturan IF-THEN, bukan probabilitas statistik atau tingkat kepastian teknis absolut.
- **Ambang Batas**:
  Aturan dinyatakan **Terpenuhi Penuh** pada kecocokan `100%`, dan **Terpenuhi Sebagian** apabila minimal `50%` kondisi terpenuhi. Gejala tunggal yang kurang dari 50% syarat aturan tidak akan memicu kesimpulan semu.
- **Daftar Aturan (`backend/app/knowledge_base/data.py`)**:
  - `R01`: Penggunaan Memori (RAM) Berlebihan (`G01, G02, G03`)
  - `R02`: Overheating dan Sistem Pendinginan Terhambat (`G06, G07, G08, G09`)
  - `R03`: Kegagalan Booting Sistem Operasi atau Media Penyimpanan (`G10, G11, G12`)
  - `R04`: Gangguan Driver atau Modul Adapter Wi-Fi (`G14, G15, G16`)
  - `R05`: Sistem Sering Mengalami Freeze atau Hang Total (`G17, G18, G04`)
  - `R06`: Blue Screen (BSOD) atau Kernel Panic Pasca Perubahan Sistem (`G19, G20, G02`)
  - `R07`: Ruang Penyimpanan Penuh dan Penurunan Performa Disk (`G01, G04, G05, G13`)
  - `R08`: Degradasi Baterai atau Gangguan Jalur Daya (`G21, G22`)
  - `R09`: Gangguan Driver Grafis atau Kartu Video GPU (`G23, G24`)
  - `R10`: Kegagalan Output Perangkat Audio Sistem (`G25, G26`)
  - `R11`: Kerusakan Berkas Sistem atau Konflik Pustaka Aplikasi (`G27, G28`)
  - `R12`: Gangguan Konfigurasi IP Ethernet atau Resolusi DNS (`G29, G30, G16`)

## Praktik Keamanan yang Diterapkan

- Validasi skema ketat menggunakan Pydantic v2 (`extra="forbid"`, batas maksimal 15 gejala per request, regex whitelist ID).
- Mesin inferensi murni menggunakan pencocokan himpunan (`set`) dan sama sekali tidak menggunakan `eval()` atau `exec()`.
- Seluruh query SQLite menggunakan parameterized SQL (`?` placeholders).
- Pembatasan ukuran request (`32 KB`), rate limiting sliding-window pada endpoint mutasi (`POST`/`DELETE`), dan header keamanan dasar (`X-Content-Type-Options: nosniff`).
- Tidak ada secret key di frontend; tidak ada rendering HTML mentah (`dangerouslySetInnerHTML`); seluruh tautan eksternal alat bantu divalidasi berprotokol `https://`.
