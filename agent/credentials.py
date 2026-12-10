"""Penyimpanan kredensial perangkat aman untuk FixIt Diagnostic Agent.

Di Windows, kredensial sinkronisasi cloud (device_id, device_token, cloud_api_url)
disimpan pada Windows Credential Manager via advapi32.dll (CredWriteW/CredReadW/CredDeleteW).
Pada platform POSIX (Linux/macOS) atau jika fallback diperlukan, file JSON disimpan
dengan izin ketat 0600 pada direktori pribadi pengguna tanpa pernah mencetak token ke log.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
from typing import Any

DEFAULT_CREDENTIAL_TARGET = "FixItDiagnosticAgent/CloudSync"


def default_agent_data_dir() -> Path:
    if os.name == "nt":
        base = Path(os.getenv("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "FixItDiagnosticAgent"
    return Path.home() / ".fixit-agent"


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
    """Abstraksi penyimpanan kredensial cloud Agent yang aman."""

    def __init__(
        self,
        storage_path: Path | None = None,
        target_name: str = DEFAULT_CREDENTIAL_TARGET,
        use_windows_keyring: bool | None = None,
    ) -> None:
        self.storage_path = storage_path or (default_agent_data_dir() / "credentials.json")
        self.target_name = target_name
        self.use_windows_keyring = (os.name == "nt") if use_windows_keyring is None else use_windows_keyring

    def save(self, credentials: dict[str, Any]) -> str:
        """Menyimpan kredensial device pairing dan mengembalikan backend penyimpanan yang dipakai."""
        clean_payload = {
            "device_id": str(credentials.get("device_id", "")),
            "device_token": str(credentials.get("device_token", "")),
            "cloud_api_url": str(credentials.get("cloud_api_url", "")).rstrip("/"),
            "device_name": str(credentials.get("device_name", "")),
            "user_email": str(credentials.get("user_email", "")),
            "paired_at": str(credentials.get("paired_at", "")),
        }
        serialized = json.dumps(clean_payload, ensure_ascii=False)

        if self.use_windows_keyring:
            if _win_write_generic_credential(
                self.target_name,
                clean_payload["device_id"] or "fixit-device",
                serialized,
            ):
                # Hapus file fallback lama jika pernah ada agar rahasia tidak tercecer
                if self.storage_path.exists():
                    try:
                        self.storage_path.unlink()
                    except OSError:
                        pass
                return "windows_credential_manager"

        self.storage_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.storage_path.parent, 0o700)
        except OSError:
            pass
        self.storage_path.write_text(serialized, encoding="utf-8")
        try:
            os.chmod(self.storage_path, 0o600)
        except OSError:
            pass
        return "restricted_local_file"

    def load(self) -> dict[str, Any] | None:
        """Membaca kredensial aktif bila perangkat sudah terpasang ke akun cloud."""
        if self.use_windows_keyring:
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
        if not parsed.get("device_id") or not parsed.get("device_token"):
            return None
        return parsed

    def clear(self) -> None:
        """Menghapus seluruh kredensial tersimpan saat perangkat diputus (disconnect)."""
        if self.use_windows_keyring:
            _win_delete_generic_credential(self.target_name)
        if self.storage_path.exists():
            try:
                self.storage_path.unlink()
            except OSError:
                pass
