"""Layanan pemeriksa rilis resmi FixIt Diagnostic Agent di GitHub Releases.

Hanya mengakses host api.github.com melalui HTTPS dengan timeout singkat dan caching,
serta tidak pernah memalsukan URL unduhan atau ukuran berkas apabila rilis belum ada.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlparse

GITHUB_OWNER = "J13PhantomByte"
GITHUB_REPO = "FixIt---Sistem-Pakar-Diagnosis"
REPO_HTML_URL = f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}"
RELEASES_PAGE_URL = f"{REPO_HTML_URL}/releases"
LATEST_RELEASE_API = f"https://api.github.com/repos/{GITHUB_OWNER}/{GITHUB_REPO}/releases/latest"

_CACHE_TTL_SECONDS = 300.0
_cached_result: dict[str, Any] | None = None
_cached_at_mono: float = 0.0


def _is_safe_github_asset_url(raw_url: str | None) -> bool:
    if not raw_url or not isinstance(raw_url, str):
        return False
    try:
        parsed = urlparse(raw_url)
        return (
            parsed.scheme == "https"
            and parsed.netloc in {"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"}
        )
    except Exception:
        return False


def get_latest_agent_release(force_refresh: bool = False) -> dict[str, Any]:
    global _cached_result, _cached_at_mono

    now = time.monotonic()
    if not force_refresh and _cached_result is not None and (now - _cached_at_mono) < _CACHE_TTL_SECONDS:
        return _cached_result

    fallback: dict[str, Any] = {
        "published": False,
        "repo_url": REPO_HTML_URL,
        "releases_page_url": RELEASES_PAGE_URL,
        "version": "1.1.0",
        "tag_name": None,
        "published_at": None,
        "windows_installer": None,
        "windows_portable": None,
        "linux_status": "source_only",
        "macos_status": "source_only",
        "status_message": "Belum ada rilis .exe yang dipublikasikan pada GitHub Releases saat ini.",
    }

    # Izinkan menonaktifkan panggilan jaringan eksternal di pengujian offline
    if os.getenv("FIXIT_DISABLE_GITHUB_LOOKUP") == "1":
        return fallback

    req = urllib.request.Request(
        LATEST_RELEASE_API,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "FixIt-ExpertSystem-Backend/1.0",
        },
        method="GET",
    )

    try:
        with urllib.request.urlopen(req, timeout=3.0) as resp:
            if resp.status != 200:
                _cached_result = fallback
                _cached_at_mono = now
                return fallback
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        if err.code == 404:
            fallback["status_message"] = (
                "Rilis GitHub untuk FixIt Diagnostic Agent belum dipublikasikan (404). "
                "Jalankan workflow GitHub Actions 'Build & Release Windows Diagnostic Agent' dengan tag v1.0.0 untuk menerbitkan installer .exe."
            )
        else:
            fallback["status_message"] = (
                f"Pemeriksaan GitHub Releases mengembalikan status HTTP {err.code}."
            )
        _cached_result = fallback
        _cached_at_mono = now
        return fallback
    except Exception:
        fallback["status_message"] = (
            "Tidak dapat menjangkau api.github.com saat ini. Periksa halaman GitHub Releases secara langsung."
        )
        _cached_result = fallback
        _cached_at_mono = now
        return fallback

    assets = data.get("assets") if isinstance(data, dict) else []
    windows_installer = None
    windows_portable = None

    if isinstance(assets, list):
        for asset in assets:
            if not isinstance(asset, dict):
                continue
            name = str(asset.get("name", ""))
            url = asset.get("browser_download_url")
            size = asset.get("size")
            if not _is_safe_github_asset_url(url):
                continue
            entry = {
                "name": name,
                "download_url": url,
                "size_bytes": int(size) if isinstance(size, int) and size >= 0 else None,
            }
            lowered = name.lower()
            if "setup" in lowered and lowered.endswith(".exe"):
                windows_installer = entry
            elif lowered.endswith(".exe"):
                windows_portable = entry

    has_windows_exe = bool(windows_installer or windows_portable)
    result = {
        "published": has_windows_exe,
        "repo_url": REPO_HTML_URL,
        "releases_page_url": data.get("html_url") if _is_safe_github_asset_url(data.get("html_url")) else RELEASES_PAGE_URL,
        "version": str(data.get("tag_name") or "1.0.0").lstrip("v"),
        "tag_name": data.get("tag_name"),
        "published_at": data.get("published_at"),
        "windows_installer": windows_installer,
        "windows_portable": windows_portable,
        "linux_status": "source_only",
        "macos_status": "source_only",
        "status_message": (
            "Executable Windows resmi tersedia untuk diunduh dari GitHub Releases."
            if has_windows_exe
            else "Rilis ditemukan di GitHub, tetapi aset executable .exe Windows belum terlampir."
        ),
    }

    _cached_result = result
    _cached_at_mono = now
    return result
