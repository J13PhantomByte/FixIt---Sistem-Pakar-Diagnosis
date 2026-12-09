"""Vercel & standalone entrypoint untuk layanan backend FastAPI FixIt.

Menjamin paket `backend.app.*` tetap dapat diimpor baik saat dijalankan dari
root repositori (`uvicorn backend.app.main:app`) maupun saat Vercel men-deploy
direktori `backend/` sebagai service root terisolasi (`root: "backend"`).
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

_BACKEND_DIR = Path(__file__).resolve().parent

try:
    import backend.app  # type: ignore[import-not-found] # noqa: F401
except ModuleNotFoundError:
    if "backend" not in sys.modules:
        pkg = types.ModuleType("backend")
        pkg.__path__ = [str(_BACKEND_DIR)]
        pkg.__package__ = "backend"
        sys.modules["backend"] = pkg

from backend.app.main import app  # noqa: E402

__all__ = ["app"]
