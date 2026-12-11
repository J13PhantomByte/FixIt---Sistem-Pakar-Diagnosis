"""Konfigurasi publik untuk FixIt Diagnostic Agent (zero-configuration).

Prioritas konfigurasi:
1. Konfigurasi publik tertanam saat build (`build_config.json` & `agent.embedded_config`).
2. Konfigurasi pengembangan eksplisit (`.env.local` / `.env`, hanya saat non-frozen).
3. Environment variables untuk pengembangan/pengujian (hanya saat non-frozen).

Tidak pernah memuat atau menyimpan `service_role` key, secret JWT, ataupun kredensial database.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from urllib.parse import urlparse

from agent.embedded_config import EMBEDDED_PUBLIC_CLOUD_CONFIG

DEFAULT_WEB_DASHBOARD_URL = "https://fixit-sistem-pakar-diagnosis.vercel.app"
_FORBIDDEN_KEY_MARKERS = ("service_role", "postgres", "secret_key", "sb_secret_")


def _candidate_build_config_paths() -> list[Path]:
    candidates: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "agent" / "build_config.json")
        candidates.append(Path(meipass) / "build_config.json")
    agent_dir = Path(__file__).resolve().parent
    candidates.append(agent_dir / "build_config.json")
    return candidates


def is_safe_public_key(raw_key: str) -> bool:
    lowered = raw_key.strip().lower()
    if not lowered:
        return False
    return not any(marker in lowered for marker in _FORBIDDEN_KEY_MARKERS)


def validate_public_supabase_url(raw_url: str | None) -> str:
    cleaned = str(raw_url or "").strip().rstrip("/")
    if not cleaned:
        raise ValueError("URL Supabase publik belum dikonfigurasi.")
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and host and host not in {"127.0.0.1", "localhost", "::1"}:
        return cleaned
    raise ValueError(
        "URL Supabase publik wajib menggunakan HTTPS yang valid (contoh: https://<PROJECT-REF>.supabase.co)."
    )


_PLACEHOLDER_KEY_MARKERS = ("your-", "your_", "placeholder", "changeme", "example")


def validate_publishable_key(raw_key: str | None) -> str:
    cleaned = str(raw_key or "").strip()
    if not cleaned:
        raise ValueError(
            "Publishable key Supabase belum dikonfigurasi (FIXIT_SUPABASE_PUBLISHABLE_KEY)."
        )
    if not is_safe_public_key(cleaned):
        raise ValueError(
            "Kunci konfigurasi cloud ditolak karena mengandung penanda kredensial rahasia server."
        )
    lowered = cleaned.lower()
    if len(cleaned) < 12 or any(marker in lowered for marker in _PLACEHOLDER_KEY_MARKERS):
        raise ValueError("Format publishable key Supabase tidak valid atau masih berupa placeholder.")
    return cleaned


def validate_cloud_config(cfg: dict[str, str]) -> dict[str, str]:
    """Memvalidasi bahwa URL Supabase publik dan publishable key sama-sama valid dan aman."""
    valid_url = validate_public_supabase_url(cfg.get("supabase_url"))
    valid_key = validate_publishable_key(cfg.get("supabase_publishable_key"))
    return {
        **cfg,
        "supabase_url": valid_url,
        "supabase_publishable_key": valid_key,
    }


def _normalize_web_url(raw_url: str | None) -> str:
    candidate = str(raw_url or "").strip().rstrip("/")
    if not candidate:
        return DEFAULT_WEB_DASHBOARD_URL
    parsed = urlparse(candidate)
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and host and host not in {"127.0.0.1", "localhost", "::1"}:
        return candidate
    return DEFAULT_WEB_DASHBOARD_URL


def load_bundled_build_config() -> dict[str, str]:
    """Membaca konfigurasi publik dari agent/build_config.json jika dibundel saat build."""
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
        if result:
            return result
    return {}


def load_embedded_public_config() -> dict[str, str]:
    """Membaca konfigurasi publik bawaan dari modul agent.embedded_config."""
    result: dict[str, str] = {}
    for key in ("supabase_url", "supabase_publishable_key", "web_dashboard_url"):
        val = EMBEDDED_PUBLIC_CLOUD_CONFIG.get(key, "")
        if isinstance(val, str) and val.strip():
            result[key] = val.strip()
    return result


def load_dev_dotenv_config() -> dict[str, str]:
    """Membaca konfigurasi publik dari .env.local/.env hanya pada mode pengembangan (non-frozen)."""
    if getattr(sys, "frozen", False):
        return {}
    repo_root = Path(__file__).resolve().parent.parent
    raw_vars: dict[str, str] = {}
    for env_name in (".env.local", ".env"):
        env_path = repo_root / env_name
        if not env_path.is_file():
            continue
        try:
            lines = env_path.read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines:
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            k, v = stripped.split("=", 1)
            key = k.strip()
            val = v.strip().strip('"').strip("'")
            if key and val and key not in raw_vars:
                raw_vars[key] = val

    result: dict[str, str] = {}
    dev_url = (raw_vars.get("FIXIT_SUPABASE_URL") or raw_vars.get("VITE_SUPABASE_URL") or "").strip()
    if dev_url:
        result["supabase_url"] = dev_url
    dev_key = (
        raw_vars.get("FIXIT_SUPABASE_PUBLISHABLE_KEY")
        or raw_vars.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or raw_vars.get("FIXIT_SUPABASE_ANON_KEY")
        or raw_vars.get("VITE_SUPABASE_ANON_KEY")
        or ""
    ).strip()
    if dev_key and is_safe_public_key(dev_key):
        result["supabase_publishable_key"] = dev_key
    dev_web = (raw_vars.get("FIXIT_WEB_DASHBOARD_URL") or raw_vars.get("FIXIT_WEB_URL") or "").strip()
    if dev_web:
        result["web_dashboard_url"] = dev_web
    return result


def resolve_cloud_config(cloud_url_override: str | None = None) -> dict[str, str]:
    """Menentukan konfigurasi cloud dengan prioritas:
    1. Embedded build-time public configuration (bundled build_config.json / embedded_config.py).
    2. Explicit development configuration (.env.local / .env, non-frozen only).
    3. Environment variables for development/testing only (non-frozen only).
    Override CLI eksplisit (--cloud-url) hanya dipakai bila diberikan langsung.
    """
    is_frozen = bool(getattr(sys, "frozen", False))
    bundled = load_bundled_build_config()
    embedded = load_embedded_public_config()
    dev_dotenv = {} if is_frozen else load_dev_dotenv_config()

    env_url = (
        ""
        if is_frozen
        else (
            os.getenv("FIXIT_SUPABASE_URL")
            or os.getenv("FIXIT_EDGE_FUNCTIONS_URL")
            or os.getenv("FIXIT_CLOUD_API_URL")
            or os.getenv("VITE_SUPABASE_URL")
            or ""
        ).strip()
    )
    env_key = (
        ""
        if is_frozen
        else (
            os.getenv("FIXIT_SUPABASE_PUBLISHABLE_KEY")
            or os.getenv("VITE_SUPABASE_PUBLISHABLE_KEY")
            or os.getenv("FIXIT_SUPABASE_ANON_KEY")
            or os.getenv("VITE_SUPABASE_ANON_KEY")
            or ""
        ).strip()
    )
    env_web = (
        ""
        if is_frozen
        else (os.getenv("FIXIT_WEB_DASHBOARD_URL") or os.getenv("FIXIT_WEB_URL") or "").strip()
    )

    cli_url = str(cloud_url_override or "").strip()
    if cli_url:
        supabase_url = cli_url
        source = "cli_override"
    elif bundled.get("supabase_url"):
        supabase_url = bundled["supabase_url"]
        source = "bundled_build_config"
    elif embedded.get("supabase_url"):
        supabase_url = embedded["supabase_url"]
        source = "embedded_build_config"
    elif dev_dotenv.get("supabase_url"):
        supabase_url = dev_dotenv["supabase_url"]
        source = "dev_dotenv"
    elif env_url:
        supabase_url = env_url
        source = "dev_env"
    else:
        supabase_url = ""
        source = "missing"

    publishable_key = (
        bundled.get("supabase_publishable_key")
        or embedded.get("supabase_publishable_key")
        or dev_dotenv.get("supabase_publishable_key")
        or env_key
        or ""
    ).strip()
    if not is_safe_public_key(publishable_key):
        publishable_key = ""

    web_dashboard_url = _normalize_web_url(
        bundled.get("web_dashboard_url")
        or embedded.get("web_dashboard_url")
        or dev_dotenv.get("web_dashboard_url")
        or env_web
        or DEFAULT_WEB_DASHBOARD_URL
    )

    return {
        "supabase_url": supabase_url.rstrip("/"),
        "supabase_publishable_key": publishable_key,
        "web_dashboard_url": web_dashboard_url,
        "config_source": source,
    }
