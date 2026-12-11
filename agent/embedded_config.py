"""Konfigurasi publik bawaan (build-time) untuk FixIt Diagnostic Agent.

Modul ini dikompilasi langsung ke dalam executable PyInstaller sehingga pengguna
akhir Windows tidak perlu mengisi URL Supabase, file .env, atau kode pairing.
Hanya menyimpan URL proyek publik, publishable key publik, dan URL website FixIt.
"""

from __future__ import annotations

EMBEDDED_PUBLIC_CLOUD_CONFIG: dict[str, str] = {
    "supabase_url": "https://uzhgqasjjncnyqxypdvt.supabase.co",
    "supabase_publishable_key": "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
    "web_dashboard_url": "https://fixit-sistem-pakar-diagnosis.vercel.app",
}
