"""Utilitas pendaftaran startup opsional Windows (HKCU Run) dengan jendela terminal terlihat."""

from __future__ import annotations

import os
from pathlib import Path
import sys

RUN_REGISTRY_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE_NAME = "FixItDiagnosticAgent"


def set_windows_autostart(enabled: bool) -> tuple[bool, str]:
    """Mengaktifkan atau menonaktifkan startup otomatis Windows untuk Agent terminal."""
    if os.name != "nt":
        return False, "Autostart Registry hanya tersedia pada Windows."

    try:
        import winreg  # type: ignore[import-not-found]
    except ImportError:
        return False, "Modul winreg tidak tersedia pada environment Python ini."

    exe_path = Path(sys.executable if getattr(sys, "frozen", False) else Path(__file__).resolve())
    if getattr(sys, "frozen", False):
        launch_cmd = f'"{exe_path}"'
    else:
        repo_root = Path(__file__).resolve().parent.parent
        launch_cmd = f'"{sys.executable}" "{repo_root / "agent" / "main.py"}"'

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REGISTRY_KEY, 0, winreg.KEY_SET_VALUE) as key:
            if enabled:
                winreg.SetValueEx(key, RUN_VALUE_NAME, 0, winreg.REG_SZ, launch_cmd)
                return True, f"Autostart Windows diaktifkan ({launch_cmd})."
            try:
                winreg.DeleteValue(key, RUN_VALUE_NAME)
                return True, "Autostart Windows berhasil dinonaktifkan."
            except FileNotFoundError:
                return True, "Autostart Windows sudah dalam keadaan nonaktif."
    except OSError as exc:
        return False, f"Gagal mengubah pengaturan autostart Windows: {exc}"
