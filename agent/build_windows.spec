# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec untuk membangun FixIt-Diagnostic-Agent.exe di Windows (Visible Terminal)."""

import json
from pathlib import Path
import sys
from PyInstaller.utils.hooks import collect_submodules

_AGENT_DIR = Path(SPECPATH).resolve()
_REPO_ROOT = _AGENT_DIR.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from agent.config import is_safe_public_key, validate_public_supabase_url  # noqa: E402
from agent.prepare_build_config import generate_build_config  # noqa: E402

_build_cfg = _AGENT_DIR / "build_config.json"
if not _build_cfg.is_file():
    generate_build_config(_build_cfg)

try:
    _cfg_data = json.loads(_build_cfg.read_text(encoding="utf-8"))
except (OSError, json.JSONDecodeError) as exc:
    raise SystemExit(f"[BUILD-ERR] Gagal membaca {_build_cfg}: {exc}") from exc

validate_public_supabase_url(_cfg_data.get("supabase_url"))
_pub_key = str(_cfg_data.get("supabase_publishable_key") or "").strip()
if not _pub_key or not is_safe_public_key(_pub_key):
    raise SystemExit("[BUILD-ERR] supabase_publishable_key wajib valid dan aman sebelum build EXE.")

hidden_imports = (
    collect_submodules("httpx")
    + collect_submodules("httpcore")
    + collect_submodules("h11")
    + collect_submodules("anyio")
    + collect_submodules("sniffio")
    + collect_submodules("certifi")
    + collect_submodules("psutil")
    + collect_submodules("agent")
    + collect_submodules("backend.app.knowledge_base")
    + collect_submodules("backend.app.engine")
    + ["agent.embedded_config", "agent.config"]
)

bundled_datas = [(str(_build_cfg), "agent")]

a = Analysis(
    ["main.py"],
    pathex=[str(_REPO_ROOT)],
    binaries=[],
    datas=bundled_datas,
    hiddenimports=hidden_imports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "numpy", "pandas", "fastapi", "uvicorn", "starlette"],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="FixIt-Diagnostic-Agent",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
