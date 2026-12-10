"""Skema Pydantic v2 untuk Cloud Auth, Device Pairing, dan Sync Diagnosis FixIt."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class UserRegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    email: str = Field(..., min_length=5, max_length=160)
    password: str = Field(..., min_length=8, max_length=128)
    display_name: str = Field(default="", max_length=80)


class UserLoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    email: str = Field(..., min_length=5, max_length=160)
    password: str = Field(..., min_length=1, max_length=128)


class CreatePairingCodeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    device_label: str | None = Field(default=None, max_length=100)


class DevicePairCloudRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    pairing_code: str = Field(..., min_length=4, max_length=16)
    device_name: str | None = Field(default=None, max_length=120)
    os_family: str = Field(default="windows", max_length=32)
    os_name: str = Field(default="Windows", max_length=120)
    os_version: str = Field(default="", max_length=120)
    architecture: str = Field(default="AMD64", max_length=32)
    hostname: str = Field(default="unknown-host", max_length=120)
    agent_version: str = Field(default="1.1.0", max_length=32)


class DeviceRegisterUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    device_id: str = Field(..., min_length=8, max_length=64)
    device_name: str | None = Field(default=None, max_length=120)
    os_name: str | None = Field(default=None, max_length=120)
    os_version: str | None = Field(default=None, max_length=120)
    hostname: str | None = Field(default=None, max_length=120)
    agent_version: str | None = Field(default=None, max_length=32)


class DeviceDisconnectRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    device_id: str | None = Field(default=None, max_length=64)


class SyncedDiagnosisCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    diagnosis_id: str = Field(..., min_length=8, max_length=64)
    idempotency_key: str | None = Field(default=None, max_length=64)
    consent_granted: bool = True
    device_id: str | None = Field(default=None, max_length=64)
    timestamp: str | None = None
    diagnosed_at: str | None = None
    category_id: str | None = None
    source_type: str = Field(default="local_agent", max_length=32)
    execution_mode: str | None = Field(default="local_forward_chaining", max_length=48)
    agent_version: str | None = Field(default=None, max_length=32)
    knowledge_base_version: str | None = Field(default=None, max_length=32)
    status: str = Field(..., max_length=32)
    selected_symptoms: list[dict[str, Any]] = Field(default_factory=list)
    unknown_symptoms: list[str] = Field(default_factory=list)
    collected_facts: list[str] = Field(default_factory=list)
    evidence: list[dict[str, Any]] = Field(default_factory=list)
    unsupported_sensors: list[str] = Field(default_factory=list)
    matched_rules: list[dict[str, Any]] = Field(default_factory=list)
    inference_trace: list[str] = Field(default_factory=list)
    summary_message: str = Field(..., max_length=2000)
    top_conclusion: str | None = Field(default=None, max_length=255)
    highest_match_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    telemetry_snapshot: dict[str, Any] | None = None
