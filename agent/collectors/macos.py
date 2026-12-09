"""Kolektor perangkat keras khusus macOS (read-only melalui sysctl dan pmset)."""

from __future__ import annotations

import re
import subprocess
from typing import Any


def _run_cmd(args: list[str], timeout: float = 2.0) -> str | None:
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            shell=False,
        )
        if proc.returncode == 0 and proc.stdout:
            return proc.stdout.strip()
    except Exception:
        return None
    return None


def get_macos_hardware_details() -> dict[str, Any]:
    details: dict[str, Any] = {
        "processor_name": _run_cmd(["sysctl", "-n", "machdep.cpu.brand_string"], timeout=1.5),
        "gpu_name": None,
        "battery_percent": None,
        "battery_charging": None,
    }

    pmset_out = _run_cmd(["pmset", "-g", "batt"], timeout=1.5)
    if pmset_out:
        pct_match = re.search(r"(\d+)%", pmset_out)
        if pct_match:
            try:
                details["battery_percent"] = float(pct_match.group(1))
            except ValueError:
                pass
        lowered = pmset_out.lower()
        if "ac power" in lowered or "charging" in lowered:
            details["battery_charging"] = True
        elif "battery power" in lowered or "discharging" in lowered:
            details["battery_charging"] = False

    return details
