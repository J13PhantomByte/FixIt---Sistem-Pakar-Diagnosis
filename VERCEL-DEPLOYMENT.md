# Panduan Deployment Vercel — FixIt Frontend SPA

Website produksi FixIt (`https://fixit-sistem-pakar-diagnosis.vercel.app`) dideploy ke **Vercel** sebagai static Single Page Application (`Vite` + `React` + `TypeScript`) tanpa serverless Python runtime dan tanpa komunikasi ke `localhost`/`127.0.0.1:47200`.

---

## 1. Pengaturan Build di Vercel

`vercel.json` di root repositori mengonfigurasi:
- **Framework Preset:** `Vite`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **SPA Rewrite:** seluruh route `/(.*)` diarahkan ke `/index.html`.
- **Source Map:** dinonaktifkan pada production build (`vite.config.ts` menetapkan `sourcemap: false`).

---

## 2. Environment Variables di Vercel

Buka **Vercel Dashboard → Project Settings → Environment Variables** dan tambahkan **hanya variabel publik `VITE_*`** berikut untuk **Production** dan **Preview**:

| Nama Variabel | Nilai | Keterangan |
|---|---|---|
| `VITE_SUPABASE_URL` | `https://[PROJECT-REF].supabase.co` | Wajib menggunakan protokol `https://` (`src/lib/supabase.ts` menolak URL non-HTTPS). |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | `<Supabase Publishable / Anon Key>` | Kunci publik aman untuk browser; dilindungi penuh oleh Row Level Security (RLS). |

> **Dilarang Keras:** Jangan pernah menambahkan `SUPABASE_SERVICE_ROLE_KEY`, `FIXIT_TOKEN_PEPPER`, atau token rahasia lain ke Vercel `VITE_*`.

---

## 3. Header Keamanan HTTP (`vercel.json`)

Setiap respons aset dan HTML di Vercel otomatis menyertakan:
- `Content-Security-Policy`:
  ```text
  default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.github.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';
  ```
  *(Perhatikan bahwa `http://127.0.0.1:47200` dan `http://localhost:47200` sudah dihapus permanen dari `connect-src`.)*
- `Strict-Transport-Security`: `max-age=31536000; includeSubDomains; preload`
- `X-Content-Type-Options`: `nosniff`
- `X-Frame-Options`: `DENY`
- `Referrer-Policy`: `strict-origin-when-cross-origin`
- `Permissions-Policy`: `geolocation=(), microphone=(), camera=()`
- Cache aset immutable `public, max-age=31536000, immutable` untuk `/assets/(.*)`.

---

## 4. Verifikasi Pasca-Deployment

Setelah deployment Vercel selesai:
1. Buka `https://fixit-sistem-pakar-diagnosis.vercel.app/#agent`.
2. Pastikan tidak ada prompt *Local network access* maupun request jaringan ke `127.0.0.1:47200` pada tab **Network** DevTools.
3. Masuk menggunakan akun Supabase, buat Kode Pairing Cloud, pasangkan `FixIt-Diagnostic-Agent.exe`, lalu uji **Minta Diagnosis Agent** hingga status berpindah `Menunggu Agent` → `Diambil Agent` → `Memindai & Forward Chaining` → `Selesai`.
