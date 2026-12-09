"""Keamanan sesi pairing, token, validasi origin CORS/PNA, anti-DNS-rebinding, dan rate-limit FixIt Agent."""

from __future__ import annotations

import hmac
import json
import os
from pathlib import Path
import re
import secrets
import sys
import time
from collections import defaultdict, deque
from threading import Lock

PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

DEFAULT_ALLOWED_ORIGINS = (
    "https://fixit-ten-orcin.vercel.app",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "https://ais-dev-n7pqw2ntghaviihuyhnyyf-614600524802.asia-southeast1.run.app",
    "https://ais-pre-n7pqw2ntghaviihuyhnyyf-614600524802.asia-southeast1.run.app",
)

# Mengizinkan domain HTTPS Vercel resmi untuk proyek FixIt (production & preview)
# tanpa membuka akses wildcard (*) ke situs pihak ketiga sembarangan.
VERCEL_FIXIT_ORIGIN_PATTERNS = (
    re.compile(r"^https://fix[-a-z0-9]*\.vercel\.app$"),
    re.compile(r"^https://[a-z0-9-]+-j13phantombyte[a-z0-9-]*\.vercel\.app$"),
)

_LOCAL_HOST_PATTERN = re.compile(r"^(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?$", re.IGNORECASE)

_EXTRA_ALLOWED_ORIGINS: tuple[str, ...] = ()

DEFAULT_PAIRING_TTL_SECONDS = 600.0   # 10 menit
DEFAULT_SESSION_TTL_SECONDS = 1800.0  # 30 menit


def set_extra_allowed_origins(origins: list[str] | tuple[str, ...]) -> None:
    """Mendaftarkan origin tambahan secara aman dari argumen CLI."""
    global _EXTRA_ALLOWED_ORIGINS
    cleaned = tuple(o.strip().rstrip("/") for o in origins if o and o.strip())
    _EXTRA_ALLOWED_ORIGINS = cleaned


def _load_config_file_origins() -> tuple[str, ...]:
    """Membaca origin tambahan opsional dari config.json tanpa perlu flag CLI."""
    candidates: list[Path] = []
    explicit = os.getenv("FIXIT_AGENT_CONFIG", "").strip()
    if explicit:
        candidates.append(Path(explicit))
    if getattr(sys, "frozen", False):
        candidates.append(Path(sys.executable).resolve().parent / "fixit-agent.config.json")
    if os.name == "nt":
        base_dir = Path(os.getenv("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        candidates.append(base_dir / "FixItDiagnosticAgent" / "config.json")
    else:
        candidates.append(Path.home() / ".fixit-agent" / "config.json")

    origins: list[str] = []
    for path in candidates:
        try:
            if not path.is_file():
                continue
            parsed = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict) and isinstance(parsed.get("allowed_origins"), list):
                for item in parsed["allowed_origins"]:
                    if isinstance(item, str) and item.strip():
                        cleaned = item.strip().rstrip("/")
                        if cleaned not in origins:
                            origins.append(cleaned)
        except (OSError, ValueError):
            continue
    return tuple(origins)


def get_allowed_origins() -> tuple[str, ...]:
    raw = os.getenv("FIXIT_AGENT_ALLOWED_ORIGINS", "").strip()
    strict = os.getenv("FIXIT_AGENT_STRICT_ORIGINS", "").strip() == "1"
    merged: list[str] = [] if (raw and strict) else list(DEFAULT_ALLOWED_ORIGINS)

    if raw:
        for origin in raw.split(","):
            cleaned = origin.strip().rstrip("/")
            if cleaned and cleaned not in merged:
                merged.append(cleaned)

    for item in _load_config_file_origins():
        if item not in merged:
            merged.append(item)

    for item in _EXTRA_ALLOWED_ORIGINS:
        if item not in merged:
            merged.append(item)

    return tuple(merged)


def get_allowed_origin_regex() -> str | None:
    """Regex origin Vercel untuk CORSMiddleware FastAPI (aktif kecuali mode strict)."""
    if os.getenv("FIXIT_AGENT_STRICT_ORIGINS", "").strip() == "1":
        return None
    return "|".join(p.pattern for p in VERCEL_FIXIT_ORIGIN_PATTERNS)


def is_origin_allowed(origin: str | None) -> bool:
    if not origin:
        return False
    normalized = origin.strip().rstrip("/")
    if normalized in get_allowed_origins():
        return True
    if os.getenv("FIXIT_AGENT_STRICT_ORIGINS", "").strip() != "1":
        return any(pattern.match(normalized) for pattern in VERCEL_FIXIT_ORIGIN_PATTERNS)
    return False


def is_local_host_header(host_header: str | None, expected_port: int | None = None) -> bool:
    """Melindungi server lokal dari serangan DNS rebinding lewat header Host."""
    if not host_header:
        return True
    match = _LOCAL_HOST_PATTERN.match(host_header.strip())
    if not match:
        return False
    port_str = match.group(1)
    if expected_port is not None and port_str is not None:
        return int(port_str) == expected_port
    return True


def generate_pairing_code(length: int = 6) -> str:
    return "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(length))


class LocalRateLimiter:
    """Pembatas laju permintaan HTTP sliding-window in-memory untuk Agent lokal."""

    def __init__(self, max_requests: int = 120, window_seconds: float = 60.0) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._buckets: dict[str, deque[float]] = defaultdict(deque)
        self._lock = Lock()

    def allow(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            bucket = self._buckets[key]
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now - bucket[0])))
                return False, retry_after
            bucket.append(now)
            return True, 0


class PairingSessionManager:
    """Mengelola pairing code berbatas waktu, persetujuan pengguna, dan token sesi in-memory."""

    def __init__(
        self,
        initial_pairing_code: str | None = None,
        pairing_ttl_seconds: float = DEFAULT_PAIRING_TTL_SECONDS,
        session_ttl_seconds: float = DEFAULT_SESSION_TTL_SECONDS,
    ) -> None:
        self._lock = Lock()
        self._pairing_ttl_seconds = max(5.0, float(pairing_ttl_seconds))
        self._session_ttl_seconds = max(5.0, float(session_ttl_seconds))
        self._pairing_code = (initial_pairing_code or generate_pairing_code()).strip().upper()
        self._pairing_issued_at: float = time.monotonic()
        self._session_token: str | None = None
        self._consent_granted: bool = False
        self._paired_origin: str | None = None
        self._paired_at: float | None = None
        self._failed_attempts: list[float] = []

    @property
    def pairing_code(self) -> str:
        with self._lock:
            return self._pairing_code

    def get_pairing_expires_in(self) -> int:
        with self._lock:
            remaining = self._pairing_ttl_seconds - (time.monotonic() - self._pairing_issued_at)
            return max(0, int(remaining))

    def refresh_pairing_code_if_expired(self) -> str | None:
        """Memutar kode pairing secara otomatis jika sudah kedaluwarsa (saat belum terhubung)."""
        with self._lock:
            now = time.monotonic()
            if (now - self._pairing_issued_at) >= self._pairing_ttl_seconds and self._session_token is None:
                self._pairing_code = generate_pairing_code()
                self._pairing_issued_at = now
                return self._pairing_code
            return None

    def is_paired(self) -> bool:
        with self._lock:
            if self._session_token is None or not self._consent_granted or self._paired_at is None:
                return False
            if (time.monotonic() - self._paired_at) >= self._session_ttl_seconds:
                self._session_token = None
                self._consent_granted = False
                self._paired_origin = None
                self._paired_at = None
                return False
            return True

    def pair(
        self,
        submitted_code: str,
        consent_granted: bool,
        origin: str | None = None,
    ) -> tuple[bool, int, str, str | None]:
        """Memverifikasi kode pairing, masa berlaku kode, dan persetujuan pengguna."""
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

            if (now - self._pairing_issued_at) >= self._pairing_ttl_seconds:
                self._pairing_code = generate_pairing_code()
                self._pairing_issued_at = now
                return (
                    False,
                    410,
                    "Kode pairing sudah kedaluwarsa. Gunakan kode pairing terbaru yang tampil pada jendela FixIt Agent.",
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
            if not self._session_token or not self._consent_granted or self._paired_at is None:
                return False
            if (time.monotonic() - self._paired_at) >= self._session_ttl_seconds:
                self._session_token = None
                self._consent_granted = False
                self._paired_origin = None
                self._paired_at = None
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
                self._pairing_issued_at = time.monotonic()
