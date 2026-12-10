# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec untuk membangun FixIt-Diagnostic-Agent.exe di Windows."""

from PyInstaller.utils.hooks import collect_submodules

hidden_imports = (
    collect_submodules("uvicorn")
    + collect_submodules("fastapi")
    + collect_submodules("starlette")
    + collect_submodules("pydantic")
    + collect_submodules("pydantic_core")
    + collect_submodules("anyio")
    + collect_submodules("h11")
    + collect_submodules("sniffio")
    + collect_submodules("psutil")
    + collect_submodules("agent")
    + collect_submodules("backend.app.knowledge_base")
    + collect_submodules("backend.app.engine")
)

a = Analysis(
    ["main.py"],
    pathex=[".."],
    binaries=[],
    datas=[],
    hiddenimports=hidden_imports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "numpy", "pandas"],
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
