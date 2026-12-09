"""Kolektor perangkat keras khusus Windows 10 dan Windows 11 (read-only)."""

from __future__ import annotations

import json
import subprocess
from typing import Any

# Flag CREATE_NO_WINDOW agar tidak memunculkan kedipan jendela CMD pada executable GUI/tray
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _run_readonly(args: list[str], timeout: float = 2.5) -> str | None:
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            shell=False,
            creationflags=_NO_WINDOW,
        )
        if proc.returncode == 0 and proc.stdout:
            return proc.stdout.strip()
    except Exception:
        return None
    return None


def get_windows_hardware_details() -> dict[str, Any]:
    """Mengambil detail hardware Windows via PowerShell CIM read-only tanpa memodifikasi sistem."""
    details: dict[str, Any] = {
        "processor_name": None,
        "disk_model": None,
        "gpu_name": None,
        "gpu_vram_gb": None,
        "gpu_utilization_percent": None,
        "gpu_temperature_celsius": None,
        "cpu_temperature_celsius": None,
        "battery_health_percent": None,
    }

    ps_script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1 Name;"
        "$disk=Get-CimInstance Win32_DiskDrive | Select-Object -First 1 Model;"
        "$gpu=Get-CimInstance Win32_VideoController | Select-Object -First 1 Name,AdapterRAM;"
        "$temp=Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature | Select-Object -First 1 CurrentTemperature;"
        "$batStatic=Get-CimInstance -Namespace root/wmi -ClassName BatteryStaticData | Select-Object -First 1 DesignedCapacity;"
        "$batFull=Get-CimInstance -Namespace root/wmi -ClassName BatteryFullChargedCapacity | Select-Object -First 1 FullChargedCapacity;"
        "[PSCustomObject]@{"
        "cpu_name=$cpu.Name;"
        "disk_model=$disk.Model;"
        "gpu_name=$gpu.Name;"
        "gpu_ram=$gpu.AdapterRAM;"
        "temp_dk=$temp.CurrentTemperature;"
        "bat_design=$batStatic.DesignedCapacity;"
        "bat_full=$batFull.FullChargedCapacity"
        "} | ConvertTo-Json -Compress"
    )

    raw = _run_readonly(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
        timeout=3.5,
    )
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                cpu_name = parsed.get("cpu_name")
                if isinstance(cpu_name, str) and cpu_name.strip():
                    details["processor_name"] = cpu_name.strip()

                disk_model = parsed.get("disk_model")
                if isinstance(disk_model, str) and disk_model.strip():
                    details["disk_model"] = disk_model.strip()

                gpu_name = parsed.get("gpu_name")
                if isinstance(gpu_name, str) and gpu_name.strip():
                    details["gpu_name"] = gpu_name.strip()

                gpu_ram = parsed.get("gpu_ram")
                if isinstance(gpu_ram, (int, float)) and gpu_ram > 0:
                    details["gpu_vram_gb"] = round(float(gpu_ram) / (1024**3), 2)

                temp_dk = parsed.get("temp_dk")
                if isinstance(temp_dk, (int, float)) and temp_dk > 0:
                    celsius = round((float(temp_dk) / 10.0) - 273.15, 1)
                    if 5.0 <= celsius <= 125.0:
                        details["cpu_temperature_celsius"] = celsius

                bat_design = parsed.get("bat_design")
                bat_full = parsed.get("bat_full")
                if (
                    isinstance(bat_design, (int, float))
                    and isinstance(bat_full, (int, float))
                    and bat_design > 0
                    and bat_full > 0
                ):
                    health = round(min(100.0, (float(bat_full) / float(bat_design)) * 100.0), 1)
                    details["battery_health_percent"] = health
        except (ValueError, TypeError):
            pass

    # Fallback tambahan untuk NVIDIA GPU apabila nvidia-smi tersedia di PATH
    nv_raw = _run_readonly(
        [
            "nvidia-smi",
            "--query-gpu=name,utilization.gpu,temperature.gpu,memory.total",
            "--format=csv,noheader,nounits",
        ],
        timeout=1.5,
    )
    if nv_raw:
        first_line = nv_raw.splitlines()[0]
        parts = [p.strip() for p in first_line.split(",")]
        if len(parts) >= 4:
            if parts[0]:
                details["gpu_name"] = parts[0]
            try:
                details["gpu_utilization_percent"] = round(float(parts[1]), 1)
            except ValueError:
                pass
            try:
                details["gpu_temperature_celsius"] = round(float(parts[2]), 1)
            except ValueError:
                pass
            try:
                mem_mib = float(parts[3])
                if mem_mib > 0:
                    details["gpu_vram_gb"] = round(mem_mib / 1024.0, 2)
            except ValueError:
                pass

    return details
