"""Endpoint REST API untuk sistem pakar FixIt."""

from __future__ import annotations

from dataclasses import asdict
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, status

from backend.app.config import get_settings
from backend.app.engine.forward_chaining import run_forward_chaining
from backend.app.engine.telemetry_mapper import diagnose_from_telemetry
from backend.app.knowledge_base.data import CATEGORIES, DIAGNOSTIC_TOOLS, RULES, SYMPTOMS
from backend.app.models.database import SQLiteDiagnosisRepository
from backend.app.schemas.diagnosis import (
    UUID_PATTERN,
    DiagnosisRequest,
    DiagnosisResponse,
    HistoryRecordDetail,
    HistorySummaryItem,
)
from backend.app.schemas.telemetry import TelemetryDiagnosisRequest
from backend.app.services.github_releases import get_latest_agent_release

router = APIRouter(prefix="/api", tags=["FixIt Expert System"])


def _get_repository() -> SQLiteDiagnosisRepository:
    settings = get_settings()
    return SQLiteDiagnosisRepository(settings.sqlite_path)


@router.get("/health")
def health_check() -> dict[str, object]:
    return {
        "status": "ok",
        "engine": "forward_chaining_rule_based",
        "categories_count": len(CATEGORIES),
        "symptoms_count": len(SYMPTOMS),
        "rules_count": len(RULES),
    }


@router.get("/categories")
def list_categories() -> dict[str, object]:
    return {
        "categories": [asdict(category) for category in CATEGORIES],
    }


@router.get("/symptoms")
def list_symptoms(
    category_id: str | None = Query(default=None, max_length=32),
) -> dict[str, object]:
    if category_id:
        valid_ids = {cat.id for cat in CATEGORIES}
        if category_id not in valid_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Kategori masalah tidak ditemukan.",
            )
        filtered = [asdict(s) for s in SYMPTOMS if category_id in s.category_ids]
    else:
        filtered = [asdict(s) for s in SYMPTOMS]

    return {
        "category_id": category_id,
        "symptoms": filtered,
        "total": len(filtered),
    }


@router.get("/rules/overview")
def list_rules_overview() -> dict[str, object]:
    return {
        "rules": [
            {
                "id": rule.id,
                "title": rule.title,
                "category_id": rule.category_id,
                "condition_ids": list(rule.conditions),
                "severity": rule.severity,
            }
            for rule in RULES
        ]
    }


@router.post("/diagnose", response_model=DiagnosisResponse)
def diagnose(payload: DiagnosisRequest) -> dict[str, object]:
    settings = get_settings()
    if len(payload.symptom_ids) > settings.max_symptoms_per_request:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Maksimal {settings.max_symptoms_per_request} gejala per permintaan diagnosis.",
        )

    if payload.category_id is not None:
        valid_cat_ids = {cat.id for cat in CATEGORIES}
        if payload.category_id not in valid_cat_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Kategori masalah yang dipilih tidak valid.",
            )

    result = run_forward_chaining(
        selected_symptom_ids=payload.symptom_ids,
        category_id=payload.category_id,
    )

    history_id: str | None = None
    created_at: str | None = None
    if payload.save_history and result["status"] != "no_valid_symptoms":
        repo = _get_repository()
        saved = repo.save_diagnosis(category_id=payload.category_id, result=result)
        history_id = saved["id"]
        created_at = saved["created_at"]

    result["history_id"] = history_id
    result["created_at"] = created_at
    return result


@router.post("/diagnose/telemetry", response_model=DiagnosisResponse)
def diagnose_telemetry(payload: TelemetryDiagnosisRequest) -> dict[str, object]:
    telemetry_dict = payload.telemetry.model_dump()
    result = diagnose_from_telemetry(telemetry_dict)

    history_id: str | None = None
    created_at: str | None = None
    if payload.save_history:
        repo = _get_repository()
        saved = repo.save_diagnosis(
            category_id=None,
            result=result,
            source_type="telemetry",
            telemetry_snapshot=telemetry_dict,
        )
        history_id = saved["id"]
        created_at = saved["created_at"]

    result["history_id"] = history_id
    result["created_at"] = created_at
    return result


@router.get("/agent/releases")
def get_agent_releases(refresh: bool = Query(default=False)) -> dict[str, object]:
    return get_latest_agent_release(force_refresh=refresh)


@router.get("/tools")
def list_diagnostic_tools(
    os_family: Literal["windows", "macos", "linux"] | None = Query(default=None),
) -> dict[str, object]:
    if os_family:
        tools = [asdict(tool) for tool in DIAGNOSTIC_TOOLS if tool.os_family == os_family]
    else:
        tools = [asdict(tool) for tool in DIAGNOSTIC_TOOLS]
    return {
        "os_family": os_family,
        "tools": tools,
    }


@router.get("/history", response_model=dict[str, list[HistorySummaryItem]])
def list_history(limit: int = Query(default=30, ge=1, le=100)) -> dict[str, object]:
    repo = _get_repository()
    return {"items": repo.list_history(limit=limit)}


@router.get("/history/{record_id}", response_model=HistoryRecordDetail)
def get_history_detail(record_id: str) -> dict[str, object]:
    if not UUID_PATTERN.match(record_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Format ID riwayat tidak valid.",
        )
    repo = _get_repository()
    record = repo.get_history_by_id(record_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Riwayat diagnosis tidak ditemukan.",
        )
    return record


@router.delete("/history/{record_id}")
def delete_history(record_id: str) -> dict[str, object]:
    if not UUID_PATTERN.match(record_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Format ID riwayat tidak valid.",
        )
    repo = _get_repository()
    deleted = repo.delete_history_by_id(record_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Riwayat diagnosis tidak ditemukan.",
        )
    return {"deleted": True, "id": record_id}
