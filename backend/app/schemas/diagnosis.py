"""Skema Pydantic untuk validasi ketat input dan output API FixIt."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

SAFE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
UUID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


class DiagnosisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    category_id: str | None = Field(default=None, max_length=32)
    symptom_ids: list[str] = Field(..., min_length=1, max_length=15)
    save_history: bool = Field(default=True)

    @field_validator("category_id")
    @classmethod
    def validate_category_id(cls, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        if not SAFE_ID_PATTERN.match(value):
            raise ValueError("Format category_id tidak valid.")
        return value

    @field_validator("symptom_ids")
    @classmethod
    def validate_symptom_ids(cls, values: list[str]) -> list[str]:
        if not values:
            raise ValueError("Minimal pilih satu gejala untuk memulai diagnosis.")
        cleaned: list[str] = []
        for item in values:
            if not isinstance(item, str) or not SAFE_ID_PATTERN.match(item.strip()):
                raise ValueError("Format ID gejala tidak valid.")
            cleaned.append(item.strip())
        return cleaned


class SymptomRef(BaseModel):
    id: str
    label: str
    description: str | None = None


class MatchedRuleItem(BaseModel):
    rule_id: str
    title: str
    category_id: str
    category_name: str
    severity: str
    match_type: Literal["full", "partial"]
    match_label: str
    match_percentage: float
    matched_count: int
    total_conditions: int
    matched_symptoms: list[SymptomRef]
    missing_symptoms: list[SymptomRef]
    conclusion: str
    reason: str
    solutions: list[str]
    derived_fact: str


class EvidenceItem(BaseModel):
    fact_id: str
    component: str
    observed: str
    threshold: str
    status: str


class DiagnosisResponse(BaseModel):
    diagnosis_id: str | None = None
    timestamp: str | None = None
    history_id: str | None = None
    created_at: str | None = None
    source_type: str = "manual"
    status: Literal["full_match", "partial_match", "no_match", "no_valid_symptoms"]
    category_id: str | None = None
    selected_symptoms: list[SymptomRef]
    unknown_symptoms: list[str]
    collected_facts: list[str] = Field(default_factory=list)
    evidence: list[EvidenceItem] = Field(default_factory=list)
    unsupported_sensors: list[str] = Field(default_factory=list)
    matched_rules: list[MatchedRuleItem]
    inference_trace: list[str]
    formula_explanation: str
    summary_message: str


class HistorySummaryItem(BaseModel):
    id: str
    category_id: str | None
    source_type: str = "manual"
    status: str
    symptom_count: int
    selected_symptoms: list[SymptomRef]
    matched_rule_count: int
    matched_rule_ids: list[str]
    top_conclusion: str | None
    highest_match_pct: float
    summary_message: str
    created_at: str


class HistoryRecordDetail(BaseModel):
    id: str
    category_id: str | None
    source_type: str = "manual"
    status: str
    selected_symptoms: list[SymptomRef]
    unknown_symptoms: list[str]
    matched_rules: list[MatchedRuleItem]
    inference_trace: list[str]
    evidence: list[EvidenceItem] = Field(default_factory=list)
    unsupported_sensors: list[str] = Field(default_factory=list)
    telemetry_snapshot: dict[str, object] | None = None
    summary_message: str
    top_conclusion: str | None
    highest_match_pct: float
    created_at: str
