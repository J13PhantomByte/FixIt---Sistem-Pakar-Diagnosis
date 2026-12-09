"""Keamanan sesi pairing, token, validasi origin CORS, dan proteksi brute-force untuk FixIt Agent."""

from __future__ import annotations

import hmac
import os
import secrets
import time
from threading import Lock

PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

DEFAULT_ALLOWED_ORIGINS = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "https://ais-dev-n7pqw2ntghaviihuyhnyyf-614600524802.asia-southeast1.run.app",
    "https://ais-pre-n7pqw2ntghaviihuyhnyyf-614600524802.asia-southeast1.run.app",
)


def get_allowed_origins() -> tuple[str, ...]:
    raw = os.getenv("FIXIT_AGENT_ALLOWED_ORIGINS", "").strip()
    if not raw:
        return DEFAULT_ALLOWED_ORIGINS
    items = tuple(origin.strip().rstrip("/") for origin in raw.split(",") if origin.strip())
    return items or DEFAULT_ALLOWED_ORIGINS


def is_origin_allowed(origin: str | None) -> bool:
    if not origin:
        return False
    normalized = origin.strip().rstrip("/")
    return normalized in get_allowed_origins()


def generate_pairing_code(length: int = 6) -> str:
    return "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(length))


class PairingSessionManager:
    """Mengelola pairing code, persetujuan pengguna, dan token sesi in-memory."""

    def __init__(self, initial_pairing_code: str | None = None) -> None:
        self._lock = Lock()
        self._pairing_code = (initial_pairing_code or generate_pairing_code()).strip().upper()
        self._session_token: str | None = None
        self._consent_granted: bool = False
        self._paired_origin: str | None = None
        self._paired_at: float | None = None
        self._failed_attempts: list[float] = []

    @property
    def pairing_code(self) -> str:
        with self._lock:
            return self._pairing_code

    def is_paired(self) -> bool:
        with self._lock:
            return self._session_token is not None and self._consent_granted

    def pair(
        self,
        submitted_code: str,
        consent_granted: bool,
        origin: str | None = None,
    ) -> tuple[bool, int, str, str | None]:
        """Memverifikasi kode pairing dan persetujuan pengguna secara aman."""
        if not consent_granted:
            return (
                False,
                400,
                "Persetujuan pengguna wajib diberikan sebelum telemetri perangkat dibagikan.",
                None,
            )

        now = time.monotonic()
        with self._lock:
            self._failed_attempts = [t for t in self._failed_attempts if now - t < 60.0]
            if len(self._failed_attempts) >= 5:
                return (
                    False,
                    429,
                    "Terlalu banyak percobaan kode pairing gagal. Tunggu 60 detik sebelum mencoba lagi.",
                    None,
                )

            cleaned = submitted_code.strip().upper().replace("-", "").replace(" ", "")
            if not cleaned or not hmac.compare_digest(cleaned, self._pairing_code):
                self._failed_attempts.append(now)
                return False, 403, "Kode pairing tidak cocok dengan kode pada Agent.", None

            self._failed_attempts.clear()
            token = secrets.token_urlsafe(32)
            self._session_token = token
            self._consent_granted = True
            self._paired_origin = origin
            self._paired_at = now
            return True, 200, "Agent berhasil terhubung dengan persetujuan pengguna.", token

    def validate_token(self, token: str | None) -> bool:
        if not token:
            return False
        with self._lock:
            if not self._session_token or not self._consent_granted:
                return False
            return hmac.compare_digest(token.strip(), self._session_token)

    def disconnect(self, regenerate_code: bool = False) -> None:
        with self._lock:
            self._session_token = None
            self._consent_granted = False
            self._paired_origin = None
            self._paired_at = None
            if regenerate_code:
                self._pairing_code = generate_pairing_code()
