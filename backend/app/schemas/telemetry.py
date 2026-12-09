"""Skema Pydantic v2 dan validator stdlib untuk telemetri Diagnostic Agent."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

SensorStatus = Literal["normal", "warning", "critical", "unsupported", "unknown"]


class CpuTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    processor_name: str | None = Field(default=None, max_length=160)
    utilization_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    physical_cores: int | None = Field(default=None, ge=1, le=512)
    logical_cores: int | None = Field(default=None, ge=1, le=1024)
    frequency_mhz: float | None = Field(default=None, ge=0.0, le=20000.0)
    temperature_celsius: float | None = Field(default=None, ge=0.0, le=150.0)
    status: SensorStatus = "unknown"
    temperature_status: SensorStatus = "unknown"


class RamTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    total_gb: float | None = Field(default=None, ge=0.0, le=16384.0)
    used_gb: float | None = Field(default=None, ge=0.0, le=16384.0)
    available_gb: float | None = Field(default=None, ge=0.0, le=16384.0)
    utilization_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    status: SensorStatus = "unknown"


class StorageTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    disk_model: str | None = Field(default=None, max_length=160)
    mount_point: str = Field(default="/", max_length=64)
    total_gb: float | None = Field(default=None, ge=0.0, le=1048576.0)
    used_gb: float | None = Field(default=None, ge=0.0, le=1048576.0)
    available_gb: float | None = Field(default=None, ge=0.0, le=1048576.0)
    utilization_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    status: SensorStatus = "unknown"


class GpuTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    name: str | None = Field(default=None, max_length=160)
    utilization_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    temperature_celsius: float | None = Field(default=None, ge=0.0, le=150.0)
    dedicated_memory_gb: float | None = Field(default=None, ge=0.0, le=1024.0)
    status: SensorStatus = "unknown"


class BatteryTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    present: bool = False
    percent: float | None = Field(default=None, ge=0.0, le=100.0)
    charging: bool | None = None
    health_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    status: SensorStatus = "unsupported"
    health_status: SensorStatus = "unsupported"


class NetworkTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    connected: bool = False
    active_adapter: str | None = Field(default=None, max_length=128)
    upload_kbps: float | None = Field(default=None, ge=0.0, le=100_000_000.0)
    download_kbps: float | None = Field(default=None, ge=0.0, le=100_000_000.0)
    status: SensorStatus = "unknown"


class SystemTelemetryIn(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    os_family: Literal["windows", "linux", "macos", "unknown"] = "unknown"
    os_name: str = Field(..., min_length=1, max_length=100)
    os_version: str = Field(..., min_length=1, max_length=160)
    hostname: str = Field(..., min_length=1, max_length=128)
    architecture: str = Field(..., min_length=1, max_length=64)
    uptime_seconds: int | None = Field(default=None, ge=0)


class HardwareTelemetrySnapshotIn(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    collected_at: str = Field(..., min_length=1, max_length=64)
    agent_version: str = Field(..., min_length=1, max_length=32)
    cpu: CpuTelemetryIn
    ram: RamTelemetryIn
    storage: StorageTelemetryIn
    gpu: GpuTelemetryIn = Field(default_factory=GpuTelemetryIn)
    battery: BatteryTelemetryIn = Field(default_factory=BatteryTelemetryIn)
    network: NetworkTelemetryIn = Field(default_factory=NetworkTelemetryIn)
    system: SystemTelemetryIn


class TelemetryDiagnosisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    consent_granted: bool
    save_history: bool = True
    telemetry: HardwareTelemetrySnapshotIn

    @field_validator("consent_granted")
    @classmethod
    def require_consent(cls, value: bool) -> bool:
        if value is not True:
            raise ValueError("Persetujuan pengguna (consent_granted=true) wajib sebelum analisis telemetri.")
        return value


from backend.app.engine.telemetry_mapper import validate_telemetry_payload_stdlib

__all__ = [
    "CpuTelemetryIn",
    "RamTelemetryIn",
    "StorageTelemetryIn",
    "GpuTelemetryIn",
    "BatteryTelemetryIn",
    "NetworkTelemetryIn",
    "SystemTelemetryIn",
    "HardwareTelemetrySnapshotIn",
    "TelemetryDiagnosisRequest",
    "validate_telemetry_payload_stdlib",
]
