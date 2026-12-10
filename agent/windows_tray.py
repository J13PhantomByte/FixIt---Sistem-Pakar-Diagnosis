"""Dukungan Windows System Tray & Startup HKCU berbasis stdlib ctypes/winreg.

Didesain ringan tanpa dependensi GUI pihak ketiga agar ukuran FixIt-Diagnostic-Agent.exe
tetap ramping dan aman. Pada OS non-Windows, fungsi tray menjadi no-op yang aman.
"""

from __future__ import annotations

import logging
import os
import sys
import threading
import webbrowser
from typing import Callable

_logger = logging.getLogger("fixit.agent.tray")
AUTOSTART_VALUE_NAME = "FixItDiagnosticAgent"
AUTOSTART_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"


def set_windows_autostart(enabled: bool, command_line: str | None = None) -> tuple[bool, str]:
    """Mengaktifkan atau menonaktifkan startup Windows khusus pengguna saat ini (HKCU)."""
    if os.name != "nt":
        return False, "Pengaturan startup Windows Registry hanya tersedia di Windows."

    try:
        import winreg  # type: ignore[import-not-found]

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            AUTOSTART_REG_PATH,
            0,
            winreg.KEY_SET_VALUE,
        ) as key:
            if enabled:
                if command_line:
                    target_cmd = command_line
                elif getattr(sys, "frozen", False):
                    target_cmd = f'"{sys.executable}" --tray'
                else:
                    target_cmd = f'"{sys.executable}" -m agent.main --tray'
                winreg.SetValueEx(key, AUTOSTART_VALUE_NAME, 0, winreg.REG_SZ, target_cmd)
                return True, f"Startup Windows diaktifkan ({AUTOSTART_VALUE_NAME})."

            try:
                winreg.DeleteValue(key, AUTOSTART_VALUE_NAME)
            except FileNotFoundError:
                pass
            return True, f"Startup Windows dinonaktifkan ({AUTOSTART_VALUE_NAME})."
    except OSError as exc:
        return False, f"Gagal memperbarui Windows Registry Run: {exc}"


class WindowsTrayController:
    """Ikon System Tray Windows minimal menggunakan Shell_NotifyIconW & PopupMenu."""

    def __init__(
        self,
        tooltip: str,
        dashboard_url: str,
        on_diagnose_now: Callable[[], None],
        on_sync_now: Callable[[], None],
        on_quit: Callable[[], None],
    ) -> None:
        self.tooltip = tooltip[:120]
        self.dashboard_url = dashboard_url
        self.on_diagnose_now = on_diagnose_now
        self.on_sync_now = on_sync_now
        self.on_quit = on_quit
        self._thread: threading.Thread | None = None
        self._stop_event = threading.Event()
        self._hwnd: int | None = None

    def start(self) -> bool:
        if os.name != "nt":
            return False
        if self._thread and self._thread.is_alive():
            return True
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_win32_loop, name="FixItWinTray", daemon=True)
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop_event.set()
        if os.name == "nt" and self._hwnd:
            try:
                import ctypes

                ctypes.windll.user32.PostMessageW(self._hwnd, 0x0010, 0, 0)  # WM_CLOSE
            except Exception:
                pass

    def _run_win32_loop(self) -> None:
        if os.name != "nt":
            return
        try:
            import ctypes
            from ctypes import wintypes

            user32 = ctypes.windll.user32
            shell32 = ctypes.windll.shell32
            kernel32 = ctypes.windll.kernel32

            WM_USER = 0x0400
            WM_TRAY = WM_USER + 20
            WM_COMMAND = 0x0111
            WM_DESTROY = 0x0002
            WM_RBUTTONUP = 0x0205
            WM_LBUTTONDBLCLK = 0x0203

            CMD_OPEN_WEB = 1001
            CMD_DIAGNOSE = 1002
            CMD_SYNC = 1003
            CMD_QUIT = 1004

            NIM_ADD = 0x00000000
            NIM_DELETE = 0x00000002
            NIF_MESSAGE = 0x00000001
            NIF_ICON = 0x00000002
            NIF_TIP = 0x00000004
            IDI_APPLICATION = 32512
            MF_STRING = 0x00000000
            MF_SEPARATOR = 0x00000800
            TPM_LEFTALIGN = 0x0000
            TPM_BOTTOMALIGN = 0x0020

            WNDPROC = ctypes.WINFUNCTYPE(
                ctypes.c_longlong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_long,
                wintypes.HWND,
                wintypes.UINT,
                wintypes.WPARAM,
                wintypes.LPARAM,
            )

            class WNDCLASSW(ctypes.Structure):
                _fields_ = [
                    ("style", wintypes.UINT),
                    ("lpfnWndProc", WNDPROC),
                    ("cbClsExtra", ctypes.c_int),
                    ("cbWndExtra", ctypes.c_int),
                    ("hInstance", wintypes.HINSTANCE),
                    ("hIcon", wintypes.HICON),
                    ("hCursor", wintypes.HANDLE),
                    ("hbrBackground", wintypes.HBRUSH),
                    ("lpszMenuName", wintypes.LPCWSTR),
                    ("lpszClassName", wintypes.LPCWSTR),
                ]

            class NOTIFYICONDATAW(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.DWORD),
                    ("hWnd", wintypes.HWND),
                    ("uID", wintypes.UINT),
                    ("uFlags", wintypes.UINT),
                    ("uCallbackMessage", wintypes.UINT),
                    ("hIcon", wintypes.HICON),
                    ("szTip", wintypes.WCHAR * 128),
                ]

            hinstance = kernel32.GetModuleHandleW(None)
            class_name = "FixItDiagnosticAgentTrayClass"

            def _show_menu(hwnd: int) -> None:
                menu = user32.CreatePopupMenu()
                user32.AppendMenuW(menu, MF_STRING, CMD_OPEN_WEB, "Buka Dashboard Cloud FixIt")
                user32.AppendMenuW(menu, MF_STRING, CMD_DIAGNOSE, "Jalankan Diagnosis Lokal Sekarang")
                user32.AppendMenuW(menu, MF_STRING, CMD_SYNC, "Sinkronkan Antrean Cloud")
                user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
                user32.AppendMenuW(menu, MF_STRING, CMD_QUIT, "Keluar dari FixIt Agent")
                pt = wintypes.POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                user32.SetForegroundWindow(hwnd)
                user32.TrackPopupMenu(menu, TPM_LEFTALIGN | TPM_BOTTOMALIGN, pt.x, pt.y, 0, hwnd, None)
                user32.DestroyMenu(menu)

            def _wnd_proc(hwnd: int, msg: int, wparam: int, lparam: int) -> int:
                if msg == WM_TRAY:
                    if lparam == WM_RBUTTONUP:
                        _show_menu(hwnd)
                        return 0
                    if lparam == WM_LBUTTONDBLCLK:
                        webbrowser.open(self.dashboard_url)
                        return 0
                elif msg == WM_COMMAND:
                    cmd_id = wparam & 0xFFFF
                    if cmd_id == CMD_OPEN_WEB:
                        webbrowser.open(self.dashboard_url)
                    elif cmd_id == CMD_DIAGNOSE:
                        threading.Thread(target=self.on_diagnose_now, daemon=True).start()
                    elif cmd_id == CMD_SYNC:
                        threading.Thread(target=self.on_sync_now, daemon=True).start()
                    elif cmd_id == CMD_QUIT:
                        threading.Thread(target=self.on_quit, daemon=True).start()
                        user32.PostQuitMessage(0)
                    return 0
                elif msg == WM_DESTROY:
                    user32.PostQuitMessage(0)
                    return 0
                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            wndproc_cb = WNDPROC(_wnd_proc)
            wc = WNDCLASSW()
            wc.lpfnWndProc = wndproc_cb
            wc.hInstance = hinstance
            wc.lpszClassName = class_name
            user32.RegisterClassW(ctypes.byref(wc))

            hwnd = user32.CreateWindowExW(
                0,
                class_name,
                "FixIt Diagnostic Agent",
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                hinstance,
                None,
            )
            if not hwnd:
                return
            self._hwnd = hwnd

            nid = NOTIFYICONDATAW()
            nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
            nid.hWnd = hwnd
            nid.uID = 1
            nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
            nid.uCallbackMessage = WM_TRAY
            nid.hIcon = user32.LoadIconW(0, IDI_APPLICATION)
            nid.szTip = self.tooltip
            shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))

            msg_struct = wintypes.MSG()
            while not self._stop_event.is_set() and user32.GetMessageW(ctypes.byref(msg_struct), 0, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg_struct))
                user32.DispatchMessageW(ctypes.byref(msg_struct))

            shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))
            user32.DestroyWindow(hwnd)
        except Exception as exc:
            _logger.warning("Windows system tray tidak aktif: %s", exc)
