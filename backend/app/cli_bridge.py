"""Bridge Python stdlib untuk menjalankan engine Forward Chaining dan SQLite langsung.

Digunakan oleh server preview terintegrasi saat FastAPI/uvicorn tidak dijalankan
sebagai proses terpisah, dengan memanggil modul knowledge_base, engine, dan database yang sama persis.
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import asdict
from typing import Any

from backend.app.config import get_settings
from backend.app.engine.forward_chaining import run_forward_chaining
from backend.app.engine.telemetry_mapper import (
    diagnose_from_telemetry,
    validate_telemetry_payload_stdlib,
)
from backend.app.knowledge_base.data import CATEGORIES, DIAGNOSTIC_TOOLS, RULES, SYMPTOMS
from backend.app.models.database import SQLiteDiagnosisRepository
from backend.app.services.github_releases import get_latest_agent_release

SAFE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
UUID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def handle_command(payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    action = payload.get("action")
    settings = get_settings()
    repo = SQLiteDiagnosisRepository(settings.sqlite_path)

    if action == "health":
        return 200, {
            "status": "ok",
            "engine": "forward_chaining_rule_based",
            "categories_count": len(CATEGORIES),
            "symptoms_count": len(SYMPTOMS),
            "rules_count": len(RULES),
        }

    if action == "categories":
        return 200, {"categories": [asdict(cat) for cat in CATEGORIES]}

    if action == "symptoms":
        category_id = payload.get("category_id")
        if category_id:
            if not isinstance(category_id, str) or category_id not in {c.id for c in CATEGORIES}:
                return 400, {"detail": "Kategori masalah tidak ditemukan."}
            filtered = [asdict(s) for s in SYMPTOMS if category_id in s.category_ids]
        else:
            filtered = [asdict(s) for s in SYMPTOMS]
        return 200, {"category_id": category_id, "symptoms": filtered, "total": len(filtered)}

    if action == "rules_overview":
        return 200, {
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

    if action == "tools":
        os_family = payload.get("os_family")
        if os_family is not None:
            if os_family not in {"windows", "macos", "linux"}:
                return 400, {"detail": "Sistem operasi harus windows, macos, atau linux."}
            tools = [asdict(t) for t in DIAGNOSTIC_TOOLS if t.os_family == os_family]
        else:
            tools = [asdict(t) for t in DIAGNOSTIC_TOOLS]
        return 200, {"os_family": os_family, "tools": tools}

    if action == "diagnose":
        raw_symptoms = payload.get("symptom_ids")
        category_id = payload.get("category_id")
        save_history = payload.get("save_history", True)

        if not isinstance(raw_symptoms, list) or len(raw_symptoms) == 0:
            return 422, {"detail": "Minimal pilih satu gejala untuk memulai diagnosis."}
        if len(raw_symptoms) > settings.max_symptoms_per_request:
            return 400, {
                "detail": f"Maksimal {settings.max_symptoms_per_request} gejala per permintaan diagnosis."
            }

        cleaned_symptoms: list[str] = []
        for item in raw_symptoms:
            if not isinstance(item, str) or not SAFE_ID_PATTERN.match(item.strip()):
                return 422, {"detail": "Format ID gejala tidak valid."}
            cleaned_symptoms.append(item.strip())

        if category_id is not None and category_id != "":
            if not isinstance(category_id, str) or category_id not in {c.id for c in CATEGORIES}:
                return 400, {"detail": "Kategori masalah yang dipilih tidak valid."}
        else:
            category_id = None

        result = run_forward_chaining(
            selected_symptom_ids=cleaned_symptoms,
            category_id=category_id,
        )
        history_id: str | None = None
        created_at: str | None = None
        if bool(save_history) and result["status"] != "no_valid_symptoms":
            saved = repo.save_diagnosis(category_id=category_id, result=result)
            history_id = saved["id"]
            created_at = saved["created_at"]

        result["history_id"] = history_id
        result["created_at"] = created_at
        return 200, result

    if action == "diagnose_telemetry":
        valid_ok, err_msg = validate_telemetry_payload_stdlib(payload)
        if not valid_ok:
            return 422, {"detail": err_msg or "Payload telemetri tidak valid."}

        telemetry_dict = payload["telemetry"]
        save_history = payload.get("save_history", True)
        result = diagnose_from_telemetry(telemetry_dict)
        history_id: str | None = None
        created_at: str | None = None
        if bool(save_history):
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
        return 200, result

    if action == "agent_releases":
        refresh = bool(payload.get("refresh", False))
        return 200, get_latest_agent_release(force_refresh=refresh)

    if action == "history_list":
        limit = payload.get("limit", 30)
        try:
            limit_int = max(1, min(int(limit), 100))
        except (TypeError, ValueError):
            return 422, {"detail": "Parameter limit tidak valid."}
        return 200, {"items": repo.list_history(limit=limit_int)}

    if action == "history_detail":
        record_id = payload.get("record_id", "")
        if not isinstance(record_id, str) or not UUID_PATTERN.match(record_id):
            return 400, {"detail": "Format ID riwayat tidak valid."}
        record = repo.get_history_by_id(record_id)
        if record is None:
            return 404, {"detail": "Riwayat diagnosis tidak ditemukan."}
        return 200, record

    if action == "history_delete":
        record_id = payload.get("record_id", "")
        if not isinstance(record_id, str) or not UUID_PATTERN.match(record_id):
            return 400, {"detail": "Format ID riwayat tidak valid."}
        deleted = repo.delete_history_by_id(record_id)
        if not deleted:
            return 404, {"detail": "Riwayat diagnosis tidak ditemukan."}
        return 200, {"deleted": True, "id": record_id}

    return 400, {"detail": "Aksi API tidak dikenal."}


def main() -> None:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if not isinstance(payload, dict):
            status_code, body = 400, {"detail": "Payload permintaan harus berupa objek JSON."}
        else:
            status_code, body = handle_command(payload)
    except json.JSONDecodeError:
        status_code, body = 400, {"detail": "Format JSON tidak valid."}
    except Exception:
        status_code, body = 500, {"detail": "Terjadi kesalahan internal pada mesin diagnosis."}

    print(json.dumps({"status_code": status_code, "body": body}, ensure_ascii=False))


if __name__ == "__main__":
    main()
