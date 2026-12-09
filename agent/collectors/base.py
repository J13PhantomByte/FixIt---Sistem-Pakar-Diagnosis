"""Skema data kolektor perangkat keras dan evaluasi status sensor FixIt Agent.

Seluruh pembacaan bersifat read-only. Apabila sensor perangkat keras tidak dapat
diakses pada perangkat tertentu, nilai dikembalikan sebagai None (JSON null) dengan
status eksplisit 'unsupported' atau 'unknown' tanpa pernah memalsukan angka.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import Any, Literal

SensorStatus = Literal["normal", "warning", "critical", "unsupported", "unknown"]


def classify_threshold(
    value: float | None,
    warning_threshold: float,
    critical_threshold: float,
    invert: bool = False,
) -> SensorStatus:
    """Klasifikasi status sensor secara deterministik."""
    if value is None:
        return "unsupported"
    if invert:
        if value <= critical_threshold:
            return "critical"
        if value <= warning_threshold:
            return "warning"
        return "normal"
    if value >= critical_threshold:
        return "critical"
    if value >= warning_threshold:
        return "warning"
    return "normal"


@dataclass
class CpuMetrics:
    processor_name: str | None
    utilization_percent: float | None
    physical_cores: int | None
    logical_cores: int | None
    frequency_mhz: float | None
    temperature_celsius: float | None
    status: SensorStatus
    temperature_status: SensorStatus


@dataclass
class RamMetrics:
    total_gb: float | None
    used_gb: float | None
    available_gb: float | None
    utilization_percent: float | None
    status: SensorStatus


@dataclass
class StorageMetrics:
    disk_model: str | None
    mount_point: str
    total_gb: float | None
    used_gb: float | None
    available_gb: float | None
    utilization_percent: float | None
    status: SensorStatus


@dataclass
class GpuMetrics:
    name: str | None
    utilization_percent: float | None
    temperature_celsius: float | None
    dedicated_memory_gb: float | None
    status: SensorStatus


@dataclass
class BatteryMetrics:
    present: bool
    percent: float | None
    charging: bool | None
    health_percent: float | None
    status: SensorStatus
    health_status: SensorStatus


@dataclass
class NetworkMetrics:
    connected: bool
    active_adapter: str | None
    upload_kbps: float | None
    download_kbps: float | None
    status: SensorStatus


@dataclass
class SystemMetrics:
    os_family: Literal["windows", "linux", "macos", "unknown"]
    os_name: str
    os_version: str
    hostname: str
    architecture: str
    uptime_seconds: int | None


@dataclass
class HardwareSnapshot:
    collected_at: str
    agent_version: str
    cpu: CpuMetrics
    ram: RamMetrics
    storage: StorageMetrics
    gpu: GpuMetrics
    battery: BatteryMetrics
    network: NetworkMetrics
    system: SystemMetrics

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()
