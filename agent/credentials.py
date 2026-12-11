"""Penyimpanan kredensial perangkat aman untuk FixIt Diagnostic Agent.

Di Windows, kredensial sinkronisasi cloud (device_id, device_token, cloud_api_url)
disimpan pada Windows Credential Manager via advapi32.dll (CredWriteW/CredReadW/CredDeleteW).
Pada platform POSIX (Linux/macOS) atau jika fallback diperlukan, file JSON disimpan
dengan izin ketat 0600 pada direktori pribadi pengguna tanpa pernah mencetak token ke log.
"""

from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
from typing import Any
import uuid

DEFAULT_CREDENTIAL_TARGET = "FixItDiagnosticAgent/CloudSync"
_DPAPI_FORMAT_V1 = "windows_dpapi_v1"
_CRYPTPROTECT_UI_FORBIDDEN = 0x1


def default_agent_data_dir() -> Path:
    if os.name == "nt":
        base = Path(os.getenv("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "FixItDiagnosticAgent"
    return Path.home() / ".fixit-agent"


def load_or_create_device_uuid(identity_path: Path | None = None) -> str:
    """Memuat UUID persisten perangkat atau membuat UUID v4 baru secara otomatis."""
    target = identity_path or (default_agent_data_dir() / "device_identity.json")
    if target.exists():
        try:
            parsed = json.loads(target.read_text(encoding="utf-8"))
            raw_uuid = parsed.get("device_uuid") if isinstance(parsed, dict) else None
            if isinstance(raw_uuid, str) and raw_uuid.strip():
                validated = str(uuid.UUID(raw_uuid.strip()))
                return validated
        except (OSError, ValueError, json.JSONDecodeError):
            pass

    new_uuid = str(uuid.uuid4())
    payload = json.dumps({"device_uuid": new_uuid}, ensure_ascii=False)
    target.parent.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        try:
            os.chmod(target.parent, 0o700)
        except OSError:
            pass
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, payload.encode("utf-8"))
        finally:
            os.close(fd)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
    else:
        target.write_text(payload, encoding="utf-8")
    return new_uuid


def _win_dpapi_protect(plaintext: bytes, entropy: bytes | None = None) -> bytes | None:
    if os.name != "nt":
        return None
    try:
        crypt32 = ctypes.windll.crypt32  # type: ignore[attr-defined]
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [
                ("cbData", wintypes.DWORD),
                ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
            ]

        crypt32.CryptProtectData.argtypes = [
            ctypes.POINTER(DATA_BLOB),
            wintypes.LPCWSTR,
            ctypes.POINTER(DATA_BLOB),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(DATA_BLOB),
        ]
        crypt32.CryptProtectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p

        in_buf = (ctypes.c_ubyte * len(plaintext)).from_buffer_copy(plaintext)
        in_blob = DATA_BLOB(len(plaintext), in_buf)

        entropy_blob_ptr = None
        if entropy:
            ent_buf = (ctypes.c_ubyte * len(entropy)).from_buffer_copy(entropy)
            ent_blob = DATA_BLOB(len(entropy), ent_buf)
            entropy_blob_ptr = ctypes.byref(ent_blob)

        out_blob = DATA_BLOB()
        ok = crypt32.CryptProtectData(
            ctypes.byref(in_blob),
            "FixItDiagnosticAgent",
            entropy_blob_ptr,
            None,
            None,
            _CRYPTPROTECT_UI_FORBIDDEN,
            ctypes.byref(out_blob),
        )
        if not ok or not out_blob.pbData or int(out_blob.cbData) <= 0:
            return None
        try:
            return ctypes.string_at(out_blob.pbData, int(out_blob.cbData))
        finally:
            kernel32.LocalFree(out_blob.pbData)
    except Exception:
        return None


def _win_dpapi_unprotect(ciphertext: bytes, entropy: bytes | None = None) -> bytes | None:
    if os.name != "nt" or not ciphertext:
        return None
    try:
        crypt32 = ctypes.windll.crypt32  # type: ignore[attr-defined]
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [
                ("cbData", wintypes.DWORD),
                ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
            ]

        crypt32.CryptUnprotectData.argtypes = [
            ctypes.POINTER(DATA_BLOB),
            ctypes.POINTER(wintypes.LPWSTR),
            ctypes.POINTER(DATA_BLOB),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(DATA_BLOB),
        ]
        crypt32.CryptUnprotectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p

        in_buf = (ctypes.c_ubyte * len(ciphertext)).from_buffer_copy(ciphertext)
        in_blob = DATA_BLOB(len(ciphertext), in_buf)

        entropy_blob_ptr = None
        if entropy:
            ent_buf = (ctypes.c_ubyte * len(entropy)).from_buffer_copy(entropy)
            ent_blob = DATA_BLOB(len(entropy), ent_buf)
            entropy_blob_ptr = ctypes.byref(ent_blob)

        out_blob = DATA_BLOB()
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(in_blob),
            None,
            entropy_blob_ptr,
            None,
            None,
            _CRYPTPROTECT_UI_FORBIDDEN,
            ctypes.byref(out_blob),
        )
        if not ok or not out_blob.pbData or int(out_blob.cbData) <= 0:
            return None
        try:
            return ctypes.string_at(out_blob.pbData, int(out_blob.cbData))
        finally:
            kernel32.LocalFree(out_blob.pbData)
    except Exception:
        return None


def _win_write_generic_credential(target_name: str, username: str, secret_blob: str) -> bool:
    if os.name != "nt":
        return False
    try:
        advapi32 = ctypes.windll.advapi32  # type: ignore[attr-defined]

        class CREDENTIALW(ctypes.Structure):
            _fields_ = [
                ("Flags", wintypes.DWORD),
                ("Type", wintypes.DWORD),
                ("TargetName", wintypes.LPWSTR),
                ("Comment", wintypes.LPWSTR),
                ("LastWritten", wintypes.FILETIME),
                ("CredentialBlobSize", wintypes.DWORD),
                ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
                ("Persist", wintypes.DWORD),
                ("AttributeCount", wintypes.DWORD),
                ("Attributes", ctypes.c_void_p),
                ("TargetAlias", wintypes.LPWSTR),
                ("UserName", wintypes.LPWSTR),
            ]

        raw_bytes = secret_blob.encode("utf-8")
        buf = (ctypes.c_ubyte * len(raw_bytes))(*raw_bytes)
        cred = CREDENTIALW()
        cred.Flags = 0
        cred.Type = 1  # CRED_TYPE_GENERIC
        cred.TargetName = target_name
        cred.Comment = "FixIt Cloud Synchronization Device Token"
        cred.CredentialBlobSize = len(raw_bytes)
        cred.CredentialBlob = buf
        cred.Persist = 2  # CRED_PERSIST_LOCAL_MACHINE
        cred.AttributeCount = 0
        cred.Attributes = None
        cred.TargetAlias = None
        cred.UserName = username

        advapi32.CredWriteW.argtypes = [ctypes.POINTER(CREDENTIALW), wintypes.DWORD]
        advapi32.CredWriteW.restype = wintypes.BOOL
        return bool(advapi32.CredWriteW(ctypes.byref(cred), 0))
    except Exception:
        return False


def _win_read_generic_credential(target_name: str) -> str | None:
    if os.name != "nt":
        return None
    try:
        advapi32 = ctypes.windll.advapi32  # type: ignore[attr-defined]

        class CREDENTIALW(ctypes.Structure):
            _fields_ = [
                ("Flags", wintypes.DWORD),
                ("Type", wintypes.DWORD),
                ("TargetName", wintypes.LPWSTR),
                ("Comment", wintypes.LPWSTR),
                ("LastWritten", wintypes.FILETIME),
                ("CredentialBlobSize", wintypes.DWORD),
                ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
                ("Persist", wintypes.DWORD),
                ("AttributeCount", wintypes.DWORD),
                ("Attributes", ctypes.c_void_p),
                ("TargetAlias", wintypes.LPWSTR),
                ("UserName", wintypes.LPWSTR),
            ]

        pcred = ctypes.POINTER(CREDENTIALW)()
        advapi32.CredReadW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.POINTER(ctypes.POINTER(CREDENTIALW)),
        ]
        advapi32.CredReadW.restype = wintypes.BOOL
        advapi32.CredFree.argtypes = [ctypes.c_void_p]
        advapi32.CredFree.restype = None

        ok = advapi32.CredReadW(target_name, 1, 0, ctypes.byref(pcred))
        if not ok or not pcred:
            return None
        try:
            size = int(pcred.contents.CredentialBlobSize)
            if size <= 0 or not pcred.contents.CredentialBlob:
                return None
            raw = bytes(pcred.contents.CredentialBlob[:size])
            return raw.decode("utf-8")
        finally:
            advapi32.CredFree(pcred)
    except Exception:
        return None


def _win_delete_generic_credential(target_name: str) -> bool:
    if os.name != "nt":
        return False
    try:
        advapi32 = ctypes.windll.advapi32  # type: ignore[attr-defined]
        advapi32.CredDeleteW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD]
        advapi32.CredDeleteW.restype = wintypes.BOOL
        return bool(advapi32.CredDeleteW(target_name, 1, 0))
    except Exception:
        return False


class AgentCredentialStore:
    """Abstraksi penyimpanan kredensial cloud Agent yang aman lintas Windows dan POSIX."""

    def __init__(
        self,
        storage_path: Path | None = None,
        target_name: str = DEFAULT_CREDENTIAL_TARGET,
        use_windows_keyring: bool | None = None,
    ) -> None:
        self.storage_path = storage_path or (default_agent_data_dir() / "credentials.json")
        self.target_name = target_name
        self.use_windows_keyring = (os.name == "nt") if use_windows_keyring is None else use_windows_keyring

    def _dpapi_entropy(self) -> bytes:
        return f"FixItDiagnosticAgent/{self.target_name}".encode("utf-8")

    def save(self, credentials: dict[str, Any]) -> str:
        """Menyimpan kredensial device pairing dan mengembalikan backend penyimpanan yang dipakai."""
        clean_payload = {
            "device_id": str(credentials.get("device_id", "")),
            "device_uuid": str(credentials.get("device_uuid", "")),
            "device_token": str(credentials.get("device_token", "")),
            "credential_version": int(credentials.get("credential_version") or 1),
            "cloud_api_url": str(credentials.get("cloud_api_url", "")).rstrip("/"),
            "device_name": str(credentials.get("device_name", "")),
            "claim_status": str(credentials.get("claim_status", "")),
            "user_email": str(credentials.get("user_email", "")),
            "paired_at": str(credentials.get("paired_at", "")),
        }
        serialized = json.dumps(clean_payload, ensure_ascii=False)

        if os.name == "nt":
            if self.use_windows_keyring and _win_write_generic_credential(
                self.target_name,
                clean_payload["device_id"] or "fixit-device",
                serialized,
            ):
                if self.storage_path.exists():
                    try:
                        self.storage_path.unlink()
                    except OSError:
                        pass
                return "windows_credential_manager"

            encrypted = _win_dpapi_protect(serialized.encode("utf-8"), entropy=self._dpapi_entropy())
            if encrypted is None:
                raise RuntimeError(
                    "Gagal mengamankan kredensial Agent dengan Windows Credential Manager atau Windows DPAPI."
                )
            envelope = {
                "format": _DPAPI_FORMAT_V1,
                "ciphertext_b64": base64.b64encode(encrypted).decode("ascii"),
            }
            self.storage_path.parent.mkdir(parents=True, exist_ok=True)
            self.storage_path.write_text(json.dumps(envelope, ensure_ascii=False), encoding="utf-8")
            return "windows_dpapi_file"

        self.storage_path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.storage_path.parent, 0o700)
        fd = os.open(
            self.storage_path,
            os.O_WRONLY | os.O_CREAT | os.O_TRUNC,
            0o600,
        )
        try:
            os.write(fd, serialized.encode("utf-8"))
        finally:
            os.close(fd)
        os.chmod(self.storage_path, 0o600)
        return "restricted_local_file"

    def load(self) -> dict[str, Any] | None:
        """Membaca kredensial aktif bila perangkat sudah terpasang ke akun cloud."""
        if os.name == "nt" and self.use_windows_keyring:
            raw_win = _win_read_generic_credential(self.target_name)
            if raw_win:
                try:
                    parsed = json.loads(raw_win)
                    if isinstance(parsed, dict) and parsed.get("device_id") and parsed.get("device_token"):
                        return parsed
                except json.JSONDecodeError:
                    pass

        if not self.storage_path.exists():
            return None
        try:
            parsed = json.loads(self.storage_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(parsed, dict):
            return None

        if os.name == "nt":
            if parsed.get("format") != _DPAPI_FORMAT_V1:
                return None
            ciphertext_b64 = parsed.get("ciphertext_b64")
            if not isinstance(ciphertext_b64, str) or not ciphertext_b64:
                return None
            try:
                ciphertext = base64.b64decode(ciphertext_b64.encode("ascii"), validate=True)
            except Exception:
                return None
            decrypted = _win_dpapi_unprotect(ciphertext, entropy=self._dpapi_entropy())
            if not decrypted:
                return None
            try:
                inner = json.loads(decrypted.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return None
            if not isinstance(inner, dict) or not inner.get("device_id") or not inner.get("device_token"):
                return None
            return inner

        if not parsed.get("device_id") or not parsed.get("device_token"):
            return None
        return parsed

    def update_token(self, new_token: str, credential_version: int) -> bool:
        """Memperbarui device_token hasil rotasi dengan mempertahankan metadata perangkat."""
        current = self.load()
        if not current:
            return False
        current["device_token"] = new_token
        current["credential_version"] = int(credential_version)
        self.save(current)
        return True

    def clear(self) -> None:
        """Menghapus seluruh kredensial tersimpan saat perangkat diputus (disconnect)."""
        if os.name == "nt" and self.use_windows_keyring:
            _win_delete_generic_credential(self.target_name)
        if self.storage_path.exists():
            try:
                self.storage_path.unlink()
            except OSError:
                pass
