"""Utilitas autentikasi & kriptografi standar untuk FixIt Cloud Backend.

Menggunakan stdlib Python (hashlib.scrypt, secrets, hmac) tanpa dependensi eksternal
dan tanpa menyimpan password maupun token dalam bentuk plaintext di basis data.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets

PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
USER_SESSION_TTL_HOURS = 24 * 7
PAIRING_CODE_TTL_MINUTES = 10


def hash_password(password: str) -> str:
    """Meng-hash password pengguna menggunakan scrypt + salt acak 16-byte."""
    salt = os.urandom(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=32,
    )
    return f"scrypt${salt.hex()}${derived.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Memverifikasi password terhadap hash scrypt secara constant-time."""
    try:
        scheme, salt_hex, digest_hex = stored_hash.split("$", 2)
    except ValueError:
        return False
    if scheme != "scrypt":
        return False
    try:
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
    except ValueError:
        return False
    candidate = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=len(expected),
    )
    return hmac.compare_digest(candidate, expected)


def hash_token(raw_token: str) -> str:
    """SHA-256 hex digest untuk menyimpan session/device/pairing token secara aman."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def generate_user_session_token() -> str:
    return f"fxt_usr_{secrets.token_urlsafe(32)}"


def generate_device_token() -> str:
    return f"fxt_dev_{secrets.token_urlsafe(36)}"


def generate_pairing_code(length: int = 8) -> str:
    return "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(length))


def extract_bearer_token(authorization_header: str | None) -> str | None:
    if not authorization_header:
        return None
    parts = authorization_header.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None
