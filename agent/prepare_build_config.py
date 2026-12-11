"""Generator dan validator konfigurasi publik saat proses build Windows EXE."""

from __future__ import annotations

import argparse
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


def generate_build_config(
    output_path: Path | None = None,
    *,
    embedded_module_path: Path | None = None,
    update_embedded_module: bool = False,
) -> dict[str, str]:
    """Membuat dan memvalidasi agent/build_config.json (serta opsional embedded_config.py) sebelum PyInstaller."""
    agent_dir = Path(__file__).resolve().parent
    target = output_path or (agent_dir / "build_config.json")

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
        os.getenv("FIXIT_WEB_DASHBOARD_URL")
        or os.getenv("FIXIT_WEB_URL")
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

    if update_embedded_module:
        mod_path = embedded_module_path or (agent_dir / "embedded_config.py")
        mod_content = (
            '"""Konfigurasi publik bawaan (build-time) untuk FixIt Diagnostic Agent.\n\n'
            "Modul ini dikompilasi langsung ke dalam executable PyInstaller sehingga pengguna\n"
            "akhir Windows tidak perlu mengisi URL Supabase, file .env, atau kode pairing.\n"
            "Hanya menyimpan URL proyek publik, publishable key publik, dan URL website FixIt.\n"
            '"""\n\n'
            "from __future__ import annotations\n\n"
            "EMBEDDED_PUBLIC_CLOUD_CONFIG: dict[str, str] = {\n"
            f'    "supabase_url": {json.dumps(supabase_url)},\n'
            f'    "supabase_publishable_key": {json.dumps(raw_key)},\n'
            f'    "web_dashboard_url": {json.dumps(web_url)},\n'
            "}\n"
        )
        mod_path.write_text(mod_content, encoding="utf-8")

    return payload


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Prepare and validate public FixIt build configuration.")
    parser.add_argument(
        "--update-embedded",
        action="store_true",
        help="Juga perbarui agent/embedded_config.py dengan nilai tervalidasi saat build.",
    )
    args = parser.parse_args(argv)
    try:
        cfg = generate_build_config(update_embedded_module=args.update_embedded)
    except Exception as exc:
        print(f"[BUILD-ERR] Validasi konfigurasi publik Supabase gagal: {exc}", file=sys.stderr)
        return 1
    print(
        f"[BUILD-OK] Konfigurasi publik siap ({cfg['supabase_url']} -> {cfg['web_dashboard_url']}).",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
