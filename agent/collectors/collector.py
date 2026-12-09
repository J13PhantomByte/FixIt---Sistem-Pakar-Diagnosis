"""Kolektor perangkat keras terpadu lintas platform untuk FixIt Diagnostic Agent."""

from __future__ import annotations

import os
import platform
import shutil
import socket
import time
from threading import Lock
from typing import Literal

from agent.collectors.base import (
    BatteryMetrics,
    CpuMetrics,
    GpuMetrics,
    HardwareSnapshot,
    NetworkMetrics,
    RamMetrics,
    SensorStatus,
    StorageMetrics,
    SystemMetrics,
    classify_threshold,
    utc_now_iso,
)
from agent.collectors.linux import (
    read_linux_battery,
    read_linux_cpu_freq_mhz,
    read_linux_cpu_name,
    read_linux_cpu_times,
    read_linux_disk_model,
    read_linux_gpu,
    read_linux_network_counters,
    read_linux_physical_cores,
    read_linux_ram_gb,
    read_linux_temperature_celsius,
    read_linux_uptime_seconds,
    read_root_storage_gb,
)
from agent.collectors.macos import get_macos_hardware_details
from agent.collectors.windows import get_windows_hardware_details
from agent.version import AGENT_VERSION

try:
    import psutil  # type: ignore[import-not-found]
except ImportError:
    psutil = None  # type: ignore[assignment]


def detect_os_family() -> Literal["windows", "linux", "macos", "unknown"]:
    sys_name = platform.system().lower()
    if "windows" in sys_name:
        return "windows"
    if "linux" in sys_name:
        return "linux"
    if "darwin" in sys_name:
        return "macos"
    return "unknown"


class HardwareCollector:
    """Mengumpulkan snapshot telemetri perangkat keras secara ringan (read-only)."""

    def __init__(self, min_interval_seconds: float = 1.5) -> None:
        self._lock = Lock()
        self._min_interval_seconds = min_interval_seconds
        self._last_snapshot: HardwareSnapshot | None = None
        self._last_collected_mono: float = 0.0

        # State delta untuk CPU & Network tanpa memblokir thread terlalu lama
        self._prev_linux_cpu: tuple[int, int] | None = read_linux_cpu_times()
        self._prev_net_time: float = time.monotonic()
        self._prev_net_bytes: tuple[int, int] | None = None

        # Cache metadata hardware statis (CPU model, disk model, GPU nama) agar ringan
        self._static_cache_mono: float = 0.0
        self._static_details: dict[str, object] = {}

        if psutil is not None:
            try:
                psutil.cpu_percent(interval=None)
                net = psutil.net_io_counters()
                if net is not None:
                    self._prev_net_bytes = (net.bytes_sent, net.bytes_recv)
            except Exception:
                pass
        elif detect_os_family() == "linux":
            _, rx, tx, _ = read_linux_network_counters()
            self._prev_net_bytes = (tx, rx)

    def _get_static_details(self, os_family: str) -> dict[str, object]:
        now = time.monotonic()
        # Refresh info statis/semi-statis setiap 30 detik saja untuk menghemat CPU
        if self._static_details and (now - self._static_cache_mono) < 30.0:
            return self._static_details

        details: dict[str, object] = {}
        if os_family == "windows":
            details = get_windows_hardware_details()
        elif os_family == "linux":
            gpu = read_linux_gpu()
            details = {
                "processor_name": read_linux_cpu_name(),
                "disk_model": read_linux_disk_model(),
                "gpu_name": gpu.get("name"),
                "gpu_vram_gb": gpu.get("dedicated_memory_gb"),
                "gpu_utilization_percent": gpu.get("utilization_percent"),
                "gpu_temperature_celsius": gpu.get("temperature_celsius"),
                "cpu_temperature_celsius": read_linux_temperature_celsius(),
                "battery_health_percent": read_linux_battery().get("health_percent"),
            }
        elif os_family == "macos":
            details = get_macos_hardware_details()

        self._static_details = details
        self._static_cache_mono = now
        return details

    def collect(self, force_refresh: bool = False) -> HardwareSnapshot:
        with self._lock:
            now_mono = time.monotonic()
            if (
                not force_refresh
                and self._last_snapshot is not None
                and (now_mono - self._last_collected_mono) < self._min_interval_seconds
            ):
                return self._last_snapshot

            os_family = detect_os_family()
            static = self._get_static_details(os_family)

            if force_refresh and self._last_snapshot is None and psutil is None and os_family == "linux":
                time.sleep(0.15)

            cpu = self._collect_cpu(os_family, static, force_refresh=force_refresh)
            ram = self._collect_ram(os_family)
            storage = self._collect_storage(os_family, static)
            gpu = self._collect_gpu(static)
            battery = self._collect_battery(os_family, static)
            network = self._collect_network(os_family, now_mono)
            system = self._collect_system(os_family)

            snapshot = HardwareSnapshot(
                collected_at=utc_now_iso(),
                agent_version=AGENT_VERSION,
                cpu=cpu,
                ram=ram,
                storage=storage,
                gpu=gpu,
                battery=battery,
                network=network,
                system=system,
            )
            self._last_snapshot = snapshot
            self._last_collected_mono = now_mono
            return snapshot

    def _collect_cpu(
        self, os_family: str, static: dict[str, object], force_refresh: bool = False
    ) -> CpuMetrics:
        processor_name = static.get("processor_name")
        if not isinstance(processor_name, str) or not processor_name.strip():
            proc = platform.processor().strip()
            processor_name = proc if (proc and proc.lower() != "unknown") else None

        util_pct: float | None = None
        phys_cores: int | None = None
        logical_cores: int | None = os.cpu_count()
        freq_mhz: float | None = None
        temp_c: float | None = None

        if psutil is not None:
            try:
                interval = 0.15 if (force_refresh and self._last_snapshot is None) else None
                util_pct = round(float(psutil.cpu_percent(interval=interval)), 1)
                phys_cores = psutil.cpu_count(logical=False)
                logical_cores = psutil.cpu_count(logical=True)
                freq = psutil.cpu_freq()
                if freq is not None and freq.current > 0:
                    freq_mhz = round(float(freq.current), 1)
                if hasattr(psutil, "sensors_temperatures"):
                    temps = psutil.sensors_temperatures() or {}
                    candidates: list[float] = []
                    for key, entries in temps.items():
                        if any(k in key.lower() for k in ("coretemp", "k10temp", "cpu", "acpitz", "zenpower")):
                            for entry in entries:
                                if entry.current and 5.0 <= entry.current <= 125.0:
                                    candidates.append(float(entry.current))
                    if candidates:
                        temp_c = round(max(candidates), 1)
            except Exception:
                pass
        elif os_family == "linux":
            current_times = read_linux_cpu_times()
            if current_times and self._prev_linux_cpu:
                dt = current_times[0] - self._prev_linux_cpu[0]
                di = current_times[1] - self._prev_linux_cpu[1]
                if dt > 0:
                    util_pct = round(max(0.0, min(100.0, ((dt - di) / dt) * 100.0)), 1)
            self._prev_linux_cpu = current_times
            phys_cores = read_linux_physical_cores()
            freq_mhz = read_linux_cpu_freq_mhz()
            temp_c = read_linux_temperature_celsius()

        if temp_c is None and isinstance(static.get("cpu_temperature_celsius"), (int, float)):
            temp_c = float(static["cpu_temperature_celsius"])

        cpu_status: SensorStatus = classify_threshold(util_pct, 75.0, 90.0)
        temp_status: SensorStatus = classify_threshold(temp_c, 78.0, 88.0)

        return CpuMetrics(
            processor_name=processor_name,
            utilization_percent=util_pct,
            physical_cores=phys_cores,
            logical_cores=logical_cores,
            frequency_mhz=freq_mhz,
            temperature_celsius=temp_c,
            status=cpu_status,
            temperature_status=temp_status,
        )

    def _collect_ram(self, os_family: str) -> RamMetrics:
        total_gb: float | None = None
        used_gb: float | None = None
        avail_gb: float | None = None
        util_pct: float | None = None

        if psutil is not None:
            try:
                vm = psutil.virtual_memory()
                total_gb = round(vm.total / (1024**3), 2)
                avail_gb = round(vm.available / (1024**3), 2)
                used_gb = round((vm.total - vm.available) / (1024**3), 2)
                util_pct = round(float(vm.percent), 1)
            except Exception:
                pass
        elif os_family == "linux":
            total_gb, used_gb, avail_gb, util_pct = read_linux_ram_gb()

        return RamMetrics(
            total_gb=total_gb,
            used_gb=used_gb,
            available_gb=avail_gb,
            utilization_percent=util_pct,
            status=classify_threshold(util_pct, 75.0, 85.0),
        )

    def _collect_storage(self, os_family: str, static: dict[str, object]) -> StorageMetrics:
        mount_point = os.environ.get("SystemDrive", "C:\\") if os_family == "windows" else "/"
        disk_model = static.get("disk_model") if isinstance(static.get("disk_model"), str) else None

        total_gb: float | None = None
        used_gb: float | None = None
        avail_gb: float | None = None
        util_pct: float | None = None

        if psutil is not None:
            try:
                usage = psutil.disk_usage(mount_point)
                total_gb = round(usage.total / (1024**3), 2)
                used_gb = round(usage.used / (1024**3), 2)
                avail_gb = round(usage.free / (1024**3), 2)
                util_pct = round(float(usage.percent), 1)
            except Exception:
                pass
        else:
            try:
                usage = shutil.disk_usage(mount_point)
                if usage.total > 0:
                    total_gb = round(usage.total / (1024**3), 2)
                    used_gb = round(usage.used / (1024**3), 2)
                    avail_gb = round(usage.free / (1024**3), 2)
                    util_pct = round((usage.used / usage.total) * 100.0, 1)
            except OSError:
                if os_family == "linux":
                    total_gb, used_gb, avail_gb, util_pct = read_root_storage_gb()

        return StorageMetrics(
            disk_model=disk_model,
            mount_point=mount_point,
            total_gb=total_gb,
            used_gb=used_gb,
            available_gb=avail_gb,
            utilization_percent=util_pct,
            status=classify_threshold(util_pct, 80.0, 90.0),
        )

    def _collect_gpu(self, static: dict[str, object]) -> GpuMetrics:
        name = static.get("gpu_name") if isinstance(static.get("gpu_name"), str) else None
        util = (
            float(static["gpu_utilization_percent"])
            if isinstance(static.get("gpu_utilization_percent"), (int, float))
            else None
        )
        temp = (
            float(static["gpu_temperature_celsius"])
            if isinstance(static.get("gpu_temperature_celsius"), (int, float))
            else None
        )
        vram = (
            float(static["gpu_vram_gb"])
            if isinstance(static.get("gpu_vram_gb"), (int, float))
            else None
        )

        if temp is not None:
            status: SensorStatus = classify_threshold(temp, 80.0, 90.0)
        elif util is not None:
            status = classify_threshold(util, 85.0, 96.0)
        elif name is not None:
            status = "normal"
        else:
            status = "unsupported"

        return GpuMetrics(
            name=name,
            utilization_percent=util,
            temperature_celsius=temp,
            dedicated_memory_gb=vram,
            status=status,
        )

    def _collect_battery(self, os_family: str, static: dict[str, object]) -> BatteryMetrics:
        present = False
        percent: float | None = None
        charging: bool | None = None
        health_percent: float | None = (
            float(static["battery_health_percent"])
            if isinstance(static.get("battery_health_percent"), (int, float))
            else None
        )

        if psutil is not None and hasattr(psutil, "sensors_battery"):
            try:
                bat = psutil.sensors_battery()
                if bat is not None:
                    present = True
                    percent = round(float(bat.percent), 1)
                    charging = bool(bat.power_plugged)
            except Exception:
                pass
        elif os_family == "linux":
            bat_info = read_linux_battery()
            present = bool(bat_info["present"])
            percent = bat_info["percent"]
            charging = bat_info["charging"]
            if health_percent is None:
                health_percent = bat_info["health_percent"]
        elif os_family == "macos":
            if isinstance(static.get("battery_percent"), (int, float)):
                present = True
                percent = float(static["battery_percent"])
                charging = (
                    bool(static["battery_charging"])
                    if static.get("battery_charging") is not None
                    else None
                )

        if not present:
            return BatteryMetrics(
                present=False,
                percent=None,
                charging=None,
                health_percent=None,
                status="unsupported",
                health_status="unsupported",
            )

        bat_status: SensorStatus = "normal"
        if percent is not None and not charging:
            bat_status = classify_threshold(percent, 20.0, 10.0, invert=True)

        health_status: SensorStatus = (
            classify_threshold(health_percent, 75.0, 55.0, invert=True)
            if health_percent is not None
            else "unsupported"
        )

        return BatteryMetrics(
            present=True,
            percent=percent,
            charging=charging,
            health_percent=health_percent,
            status=bat_status,
            health_status=health_status,
        )

    def _collect_network(self, os_family: str, now_mono: float) -> NetworkMetrics:
        elapsed = max(0.2, now_mono - self._prev_net_time)
        active_adapter: str | None = None
        connected = False
        upload_kbps: float | None = None
        download_kbps: float | None = None

        if psutil is not None:
            try:
                stats = psutil.net_if_stats()
                for name, st in stats.items():
                    if name.lower().startswith("lo") or "loopback" in name.lower():
                        continue
                    if st.isup:
                        connected = True
                        active_adapter = name
                        break

                counters = psutil.net_io_counters()
                if counters is not None:
                    cur_pair = (counters.bytes_sent, counters.bytes_recv)
                    if self._prev_net_bytes is not None:
                        sent_delta = max(0, cur_pair[0] - self._prev_net_bytes[0])
                        recv_delta = max(0, cur_pair[1] - self._prev_net_bytes[1])
                        upload_kbps = round((sent_delta / 1024.0) / elapsed, 1)
                        download_kbps = round((recv_delta / 1024.0) / elapsed, 1)
                    self._prev_net_bytes = cur_pair
            except Exception:
                pass
        elif os_family == "linux":
            iface, rx, tx, is_up = read_linux_network_counters()
            active_adapter = iface
            connected = is_up
            if self._prev_net_bytes is not None:
                sent_delta = max(0, tx - self._prev_net_bytes[0])
                recv_delta = max(0, rx - self._prev_net_bytes[1])
                upload_kbps = round((sent_delta / 1024.0) / elapsed, 1)
                download_kbps = round((recv_delta / 1024.0) / elapsed, 1)
            self._prev_net_bytes = (tx, rx)

        self._prev_net_time = now_mono
        net_status: SensorStatus = "normal" if connected else "warning"
        return NetworkMetrics(
            connected=connected,
            active_adapter=active_adapter,
            upload_kbps=upload_kbps,
            download_kbps=download_kbps,
            status=net_status,
        )

    def _collect_system(
        self, os_family: Literal["windows", "linux", "macos", "unknown"]
    ) -> SystemMetrics:
        uptime_seconds: int | None = None
        if psutil is not None:
            try:
                uptime_seconds = max(0, int(time.time() - psutil.boot_time()))
            except Exception:
                pass
        elif os_family == "linux":
            uptime_seconds = read_linux_uptime_seconds()

        os_name = platform.system()
        os_version = platform.version() or platform.release()
        if os_family == "windows":
            os_name = f"Windows {platform.release()}"

        return SystemMetrics(
            os_family=os_family,
            os_name=os_name,
            os_version=os_version,
            hostname=socket.gethostname(),
            architecture=platform.machine() or "unknown",
            uptime_seconds=uptime_seconds,
        )


SUPPORTED_DIAGNOSTIC_OPERATIONS = frozenset(
    {
        "system_snapshot",
        "cpu_memory_check",
        "storage_health_check",
        "network_connectivity_check",
        "battery_power_check",
    }
)


def run_validated_diagnostic_operation(
    collector: HardwareCollector,
    payload: dict[str, object],
) -> tuple[bool, int, dict[str, object]]:
    """Menjalankan operasi diagnostik read-only tervalidasi (tanpa eksekusi shell)."""
    unknown_keys = sorted(k for k in payload.keys() if k != "operation")
    if unknown_keys:
        return (
            False,
            422,
            {
                "detail": (
                    "Parameter tidak diizinkan pada endpoint diagnostik: "
                    + ", ".join(unknown_keys)
                )
            },
        )

    operation = payload.get("operation", "system_snapshot")
    if not isinstance(operation, str) or operation not in SUPPORTED_DIAGNOSTIC_OPERATIONS:
        return (
            False,
            422,
            {
                "detail": (
                    "Operasi diagnostik tidak didukung. Pilihan valid: "
                    + ", ".join(sorted(SUPPORTED_DIAGNOSTIC_OPERATIONS))
                )
            },
        )

    snapshot = collector.collect(force_refresh=True).to_dict()
    findings: list[dict[str, object]] = []

    if operation in {"system_snapshot", "cpu_memory_check"}:
        findings.append({"component": "cpu", "status": snapshot["cpu"]["status"], "data": snapshot["cpu"]})
        findings.append({"component": "ram", "status": snapshot["ram"]["status"], "data": snapshot["ram"]})
    if operation in {"system_snapshot", "storage_health_check"}:
        findings.append(
            {"component": "storage", "status": snapshot["storage"]["status"], "data": snapshot["storage"]}
        )
    if operation in {"system_snapshot", "network_connectivity_check"}:
        findings.append(
            {"component": "network", "status": snapshot["network"]["status"], "data": snapshot["network"]}
        )
    if operation in {"system_snapshot", "battery_power_check"}:
        findings.append(
            {"component": "battery", "status": snapshot["battery"]["status"], "data": snapshot["battery"]}
        )
    if operation == "system_snapshot":
        findings.append({"component": "gpu", "status": snapshot["gpu"]["status"], "data": snapshot["gpu"]})

    return (
        True,
        200,
        {
            "operation": operation,
            "status": "completed",
            "read_only": True,
            "summary": f"Pemeriksaan diagnostik '{operation}' selesai dalam mode baca-saja.",
            "findings": findings,
            "snapshot": snapshot,
        },
    )
