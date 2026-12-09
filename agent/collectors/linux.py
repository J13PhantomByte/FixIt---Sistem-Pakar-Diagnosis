"""Kolektor perangkat keras khusus Linux (read-only melalui /proc, /sys, dan utilitas sistem)."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any


def read_linux_cpu_name() -> str | None:
    try:
        cpuinfo = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
        vendor: str | None = None
        for line in cpuinfo.splitlines():
            lowered = line.lower()
            if lowered.startswith("model name"):
                _, _, val = line.partition(":")
                cleaned = val.strip()
                if cleaned and cleaned.lower() != "unknown":
                    return cleaned
            elif lowered.startswith("vendor_id") and vendor is None:
                _, _, val = line.partition(":")
                cleaned = val.strip()
                if cleaned:
                    vendor = cleaned
        return vendor
    except OSError:
        return None


def read_linux_physical_cores() -> int | None:
    try:
        cpuinfo = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
        for line in cpuinfo.splitlines():
            if line.lower().startswith("cpu cores"):
                _, _, val = line.partition(":")
                try:
                    cores = int(val.strip())
                    if cores > 0:
                        return cores
                except ValueError:
                    continue
    except OSError:
        return None
    return None


def read_linux_cpu_times() -> tuple[int, int] | None:
    try:
        first_line = Path("/proc/stat").read_text(encoding="utf-8", errors="ignore").splitlines()[0]
        parts = first_line.split()
        if parts[0] != "cpu":
            return None
        values = [int(x) for x in parts[1:]]
        idle = values[3] + (values[4] if len(values) > 4 else 0)
        total = sum(values)
        return total, idle
    except Exception:
        return None


def read_linux_cpu_freq_mhz() -> float | None:
    try:
        cpuinfo = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
        freqs: list[float] = []
        for line in cpuinfo.splitlines():
            if line.lower().startswith("cpu mhz"):
                _, _, val = line.partition(":")
                try:
                    freqs.append(float(val.strip()))
                except ValueError:
                    continue
        if freqs:
            return round(sum(freqs) / len(freqs), 1)
    except OSError:
        return None
    return None


def read_linux_ram_gb() -> tuple[float | None, float | None, float | None, float | None]:
    try:
        meminfo = Path("/proc/meminfo").read_text(encoding="utf-8", errors="ignore")
        kv: dict[str, int] = {}
        for line in meminfo.splitlines():
            if ":" not in line:
                continue
            key, val = line.split(":", 1)
            num_part = val.strip().split()[0]
            try:
                kv[key.strip()] = int(num_part)
            except ValueError:
                continue
        total_kb = kv.get("MemTotal")
        avail_kb = kv.get("MemAvailable", kv.get("MemFree"))
        if total_kb and avail_kb is not None and total_kb > 0:
            used_kb = max(0, total_kb - avail_kb)
            total_gb = round(total_kb / (1024**2), 2)
            avail_gb = round(avail_kb / (1024**2), 2)
            used_gb = round(used_kb / (1024**2), 2)
            pct = round((used_kb / total_kb) * 100.0, 1)
            return total_gb, used_gb, avail_gb, pct
    except OSError:
        return None, None, None, None
    return None, None, None, None


def read_linux_uptime_seconds() -> int | None:
    try:
        raw = Path("/proc/uptime").read_text(encoding="utf-8", errors="ignore").strip()
        first = raw.split()[0]
        return int(float(first))
    except Exception:
        return None


def read_linux_temperature_celsius() -> float | None:
    thermal_root = Path("/sys/class/thermal")
    if not thermal_root.exists():
        return None
    readings: list[float] = []
    try:
        for zone in thermal_root.glob("thermal_zone*"):
            temp_file = zone / "temp"
            if temp_file.exists():
                raw = temp_file.read_text(encoding="utf-8", errors="ignore").strip()
                try:
                    val = float(raw)
                    celsius = val / 1000.0 if val > 200 else val
                    if 5.0 <= celsius <= 125.0:
                        readings.append(celsius)
                except ValueError:
                    continue
    except OSError:
        return None
    if readings:
        return round(max(readings), 1)
    return None


def read_linux_disk_model() -> str | None:
    block_root = Path("/sys/block")
    if not block_root.exists():
        return None
    try:
        for dev in sorted(block_root.iterdir()):
            if dev.name.startswith(("loop", "ram", "zram")):
                continue
            model_file = dev / "device" / "model"
            if model_file.exists():
                model = model_file.read_text(encoding="utf-8", errors="ignore").strip()
                if model:
                    return model
    except OSError:
        return None
    return None


def read_linux_battery() -> dict[str, Any]:
    power_root = Path("/sys/class/power_supply")
    if not power_root.exists():
        return {"present": False, "percent": None, "charging": None, "health_percent": None}
    try:
        for entry in sorted(power_root.iterdir()):
            if not entry.name.startswith("BAT"):
                continue
            cap_file = entry / "capacity"
            status_file = entry / "status"
            percent = None
            charging = None
            health = None
            if cap_file.exists():
                try:
                    percent = round(float(cap_file.read_text(encoding="utf-8").strip()), 1)
                except ValueError:
                    pass
            if status_file.exists():
                st = status_file.read_text(encoding="utf-8", errors="ignore").strip().lower()
                if st in {"charging", "full"}:
                    charging = True
                elif st in {"discharging", "not charging"}:
                    charging = False

            full_file = entry / "energy_full"
            design_file = entry / "energy_full_design"
            if not full_file.exists():
                full_file = entry / "charge_full"
                design_file = entry / "charge_full_design"
            if full_file.exists() and design_file.exists():
                try:
                    full_v = float(full_file.read_text(encoding="utf-8").strip())
                    design_v = float(design_file.read_text(encoding="utf-8").strip())
                    if design_v > 0:
                        health = round(min(100.0, (full_v / design_v) * 100.0), 1)
                except ValueError:
                    pass

            return {
                "present": True,
                "percent": percent,
                "charging": charging,
                "health_percent": health,
            }
    except OSError:
        pass
    return {"present": False, "percent": None, "charging": None, "health_percent": None}


def read_linux_network_counters() -> tuple[str | None, int, int, bool]:
    """Membaca byte rx/tx antar antarmuka aktif dari /proc/net/dev."""
    try:
        lines = Path("/proc/net/dev").read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return None, 0, 0, False

    best_iface: str | None = None
    best_rx = 0
    best_tx = 0
    total_bytes = -1

    for line in lines[2:]:
        if ":" not in line:
            continue
        iface_part, data_part = line.split(":", 1)
        iface = iface_part.strip()
        if iface == "lo":
            continue
        cols = data_part.split()
        if len(cols) < 10:
            continue
        try:
            rx_bytes = int(cols[0])
            tx_bytes = int(cols[8])
        except ValueError:
            continue

        operstate_path = Path(f"/sys/class/net/{iface}/operstate")
        is_up = True
        if operstate_path.exists():
            state = operstate_path.read_text(encoding="utf-8", errors="ignore").strip().lower()
            is_up = state in {"up", "unknown"}

        if is_up and (rx_bytes + tx_bytes) > total_bytes:
            total_bytes = rx_bytes + tx_bytes
            best_iface = iface
            best_rx = rx_bytes
            best_tx = tx_bytes

    return best_iface, best_rx, best_tx, best_iface is not None


def read_linux_gpu() -> dict[str, Any]:
    details: dict[str, Any] = {
        "name": None,
        "utilization_percent": None,
        "temperature_celsius": None,
        "dedicated_memory_gb": None,
    }
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,utilization.gpu,temperature.gpu,memory.total",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=1.2,
            shell=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            parts = [p.strip() for p in proc.stdout.splitlines()[0].split(",")]
            if len(parts) >= 4:
                details["name"] = parts[0] or None
                try:
                    details["utilization_percent"] = round(float(parts[1]), 1)
                except ValueError:
                    pass
                try:
                    details["temperature_celsius"] = round(float(parts[2]), 1)
                except ValueError:
                    pass
                try:
                    details["dedicated_memory_gb"] = round(float(parts[3]) / 1024.0, 2)
                except ValueError:
                    pass
                return details
    except Exception:
        pass

    try:
        proc = subprocess.run(
            ["lspci"],
            capture_output=True,
            text=True,
            timeout=1.2,
            shell=False,
        )
        if proc.returncode == 0 and proc.stdout:
            for line in proc.stdout.splitlines():
                if "VGA compatible controller" in line or "3D controller" in line:
                    _, _, desc = line.partition(": ")
                    if desc.strip():
                        details["name"] = desc.strip()
                        break
    except Exception:
        pass

    return details


def read_root_storage_gb() -> tuple[float | None, float | None, float | None, float | None]:
    try:
        st = os.statvfs("/")
        total = st.f_blocks * st.f_frsize
        avail = st.f_bavail * st.f_frsize
        used = max(0, total - (st.f_bfree * st.f_frsize))
        if total > 0:
            total_gb = round(total / (1024**3), 2)
            used_gb = round(used / (1024**3), 2)
            avail_gb = round(avail / (1024**3), 2)
            pct = round((used / total) * 100.0, 1)
            return total_gb, used_gb, avail_gb, pct
    except OSError:
        return None, None, None, None
    return None, None, None, None
