"""Konfigurasi aplikasi FixIt berbasis environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[2]
DEFAULT_SQLITE_PATH = BASE_DIR / "backend" / "data" / "fixit.db"


def _parse_int(value: str | None, default: int) -> int:
    if not value:
        return default
    try:
        parsed = int(value)
        return parsed if parsed > 0 else default
    except ValueError:
        return default


def _parse_origins(raw: str | None) -> tuple[str, ...]:
    if not raw:
        return (
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        )
    origins = tuple(item.strip() for item in raw.split(",") if item.strip())
    return origins or ("http://localhost:3000",)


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
    raw_sqlite = os.getenv("FIXIT_SQLITE_PATH", str(DEFAULT_SQLITE_PATH))
    sqlite_path = Path(raw_sqlite)
    if not sqlite_path.is_absolute():
        sqlite_path = (BASE_DIR / sqlite_path).resolve()

    return Settings(
        env=os.getenv("FIXIT_ENV", "development"),
        sqlite_path=sqlite_path,
        database_url=os.getenv("DATABASE_URL"),
        allowed_origins=_parse_origins(os.getenv("FIXIT_ALLOWED_ORIGINS")),
        max_symptoms_per_request=_parse_int(os.getenv("FIXIT_MAX_SYMPTOMS_PER_REQUEST"), 15),
        max_request_bytes=_parse_int(os.getenv("FIXIT_MAX_REQUEST_BYTES"), 32768),
        rate_limit_requests=_parse_int(os.getenv("FIXIT_RATE_LIMIT_REQUESTS"), 30),
        rate_limit_window_seconds=_parse_int(os.getenv("FIXIT_RATE_LIMIT_WINDOW_SECONDS"), 60),
    )
