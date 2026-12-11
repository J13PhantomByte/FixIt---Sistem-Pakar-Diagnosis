"""Konfigurasi publik untuk FixIt Diagnostic Agent (zero-configuration).

Hanya memuat URL project Supabase publik, publishable/anon key publik, dan URL
dashboard website FixIt. Tidak pernah memuat atau menyimpan `service_role` key,
secret JWT, ataupun kredensial database.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from urllib.parse import urlparse

DEFAULT_WEB_DASHBOARD_URL = "https://fixit-ten-orcin.vercel.app"
_FORBIDDEN_KEY_MARKERS = ("service_role", "postgres", "secret_key")


def _candidate_build_config_paths() -> list[Path]:
    candidates: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "agent" / "build_config.json")
        candidates.append(Path(meipass) / "build_config.json")
    agent_dir = Path(__file__).resolve().parent
    candidates.append(agent_dir / "build_config.json")
    return candidates


def load_bundled_build_config() -> dict[str, str]:
    """Membaca konfigurasi publik opsional yang dibundel saat build PyInstaller."""
    for path in _candidate_build_config_paths():
        if not path.is_file():
            continue
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(parsed, dict):
            continue
        result: dict[str, str] = {}
        for key in ("supabase_url", "supabase_publishable_key", "web_dashboard_url"):
            val = parsed.get(key)
            if isinstance(val, str) and val.strip():
                result[key] = val.strip()
        return result
    return {}


def _is_safe_public_key(raw_key: str) -> bool:
    lowered = raw_key.strip().lower()
    if not lowered:
        return False
    return not any(marker in lowered for marker in _FORBIDDEN_KEY_MARKERS)


def _normalize_web_url(raw_url: str | None) -> str:
    candidate = str(raw_url or "").strip().rstrip("/")
    if not candidate:
        return DEFAULT_WEB_DASHBOARD_URL
    parsed = urlparse(candidate)
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and host and host not in {"127.0.0.1", "localhost", "::1"}:
        return candidate
    return DEFAULT_WEB_DASHBOARD_URL


def resolve_cloud_config(cloud_url_override: str | None = None) -> dict[str, str]:
    """Menggabungkan konfigurasi dari argumen CLI, environment variable, dan build_config.json."""
    bundled = load_bundled_build_config()

    env_url = (
        os.getenv("FIXIT_SUPABASE_URL")
        or os.getenv("FIXIT_EDGE_FUNCTIONS_URL")
        or os.getenv("FIXIT_CLOUD_API_URL")
        or ""
    ).strip()
    supabase_url = str(cloud_url_override or "").strip() or env_url or bundled.get("supabase_url", "")

    env_key = (
        os.getenv("FIXIT_SUPABASE_PUBLISHABLE_KEY")
        or os.getenv("FIXIT_SUPABASE_ANON_KEY")
        or ""
    ).strip()
    publishable_key = env_key or bundled.get("supabase_publishable_key", "")
    if not _is_safe_public_key(publishable_key):
        publishable_key = ""

    env_web = (os.getenv("FIXIT_WEB_URL") or "").strip()
    web_dashboard_url = _normalize_web_url(env_web or bundled.get("web_dashboard_url"))

    return {
        "supabase_url": supabase_url.rstrip("/"),
        "supabase_publishable_key": publishable_key,
        "web_dashboard_url": web_dashboard_url,
    }
