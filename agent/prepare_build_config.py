"""Generator dan validator konfigurasi publik saat proses build Windows EXE."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys

if not getattr(sys, "frozen", False):
    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

from agent.config import DEFAULT_WEB_DASHBOARD_URL, is_safe_public_key, validate_public_supabase_url  # noqa: E402
from agent.embedded_config import EMBEDDED_PUBLIC_CLOUD_CONFIG  # noqa: E402


def generate_build_config(output_path: Path | None = None) -> dict[str, str]:
    """Membuat dan memvalidasi agent/build_config.json sebelum kompilasi PyInstaller."""
    target = output_path or (Path(__file__).resolve().parent / "build_config.json")

    raw_url = (
        os.getenv("FIXIT_SUPABASE_URL")
        or os.getenv("VITE_SUPABASE_URL")
        or EMBEDDED_PUBLIC_CLOUD_CONFIG.get("supabase_url", "")
    ).strip()
    raw_key = (
        os.getenv("FIXIT_SUPABASE_PUBLISHABLE_KEY")
        or os.getenv("VITE_SUPABASE_PUBLISHABLE_KEY")
        or os.getenv("FIXIT_SUPABASE_ANON_KEY")
        or os.getenv("VITE_SUPABASE_ANON_KEY")
        or EMBEDDED_PUBLIC_CLOUD_CONFIG.get("supabase_publishable_key", "")
    ).strip()
    raw_web = (
        os.getenv("FIXIT_WEB_URL")
        or EMBEDDED_PUBLIC_CLOUD_CONFIG.get("web_dashboard_url", DEFAULT_WEB_DASHBOARD_URL)
    ).strip()

    supabase_url = validate_public_supabase_url(raw_url)
    if not raw_key or not is_safe_public_key(raw_key):
        raise ValueError(
            "Public Supabase publishable/anon key wajib valid dan tidak boleh berupa secret/service_role key."
        )
    web_url = validate_public_supabase_url(raw_web)

    payload = {
        "supabase_url": supabase_url,
        "supabase_publishable_key": raw_key,
        "web_dashboard_url": web_url,
    }
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return payload


def main() -> int:
    try:
        cfg = generate_build_config()
    except Exception as exc:
        print(f"[BUILD-ERR] Validasi konfigurasi publik Supabase gagal: {exc}", file=sys.stderr)
        return 1
    print(
        f"[BUILD-OK] Konfigurasi publik agent/build_config.json siap ({cfg['supabase_url']}).",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
