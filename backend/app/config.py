"""Konfigurasi aplikasi FixIt berbasis environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
BASE_DIR = BACKEND_DIR.parent
DEFAULT_SQLITE_PATH = BACKEND_DIR / "data" / "fixit.db"


def _parse_int(value: str | None, default: int) -> int:
    if not value:
        return default
    try:
        parsed = int(value)
        return parsed if parsed > 0 else default
    except ValueError:
        return default


def _parse_origins(raw: str | None) -> tuple[str, ...]:
    if raw:
        origins = tuple(item.strip().rstrip("/") for item in raw.split(",") if item.strip())
        return origins or ("http://localhost:3000",)

    defaults: list[str] = [
        "https://fixit-ten-orcin.vercel.app",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]
    for env_key in ("VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL"):
        host = os.getenv(env_key, "").strip().removeprefix("https://").removeprefix("http://").rstrip("/")
        if host:
            origin = f"https://{host}"
            if origin not in defaults:
                defaults.append(origin)
    return tuple(defaults)


@dataclass(frozen=True)
class Settings:
    env: str
    sqlite_path: Path
    database_url: str | None
    allowed_origins: tuple[str, ...]
    max_symptoms_per_request: int
    max_request_bytes: int
    rate_limit_requests: int
    rate_limit_window_seconds: int


def get_settings() -> Settings:
    raw_sqlite = os.getenv("FIXIT_SQLITE_PATH", "").strip()
    if raw_sqlite:
        sqlite_path = Path(raw_sqlite)
        if not sqlite_path.is_absolute():
            sqlite_path = (BASE_DIR / sqlite_path).resolve()
    elif os.getenv("VERCEL") == "1":
        # Sistem berkas Lambda Vercel hanya mengizinkan penulisan di /tmp (ephemeral/non-persistent).
        sqlite_path = Path("/tmp/fixit.db")
    else:
        sqlite_path = DEFAULT_SQLITE_PATH

    vercel_env = os.getenv("VERCEL_ENV", "").strip()
    default_env = "production" if vercel_env == "production" else "development"

    return Settings(
        env=os.getenv("FIXIT_ENV", default_env),
        sqlite_path=sqlite_path,
        database_url=os.getenv("DATABASE_URL"),
        allowed_origins=_parse_origins(os.getenv("FIXIT_ALLOWED_ORIGINS")),
        max_symptoms_per_request=_parse_int(os.getenv("FIXIT_MAX_SYMPTOMS_PER_REQUEST"), 15),
        max_request_bytes=_parse_int(os.getenv("FIXIT_MAX_REQUEST_BYTES"), 131072),
        rate_limit_requests=_parse_int(os.getenv("FIXIT_RATE_LIMIT_REQUESTS"), 30),
        rate_limit_window_seconds=_parse_int(os.getenv("FIXIT_RATE_LIMIT_WINDOW_SECONDS"), 60),
    )
