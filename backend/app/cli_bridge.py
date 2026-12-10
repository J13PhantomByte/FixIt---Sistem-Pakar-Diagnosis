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

from backend.app.auth import extract_bearer_token
from backend.app.config import get_settings
from backend.app.engine.forward_chaining import run_forward_chaining
from backend.app.engine.telemetry_mapper import (
    diagnose_from_telemetry,
    validate_telemetry_payload_stdlib,
)
from backend.app.knowledge_base.data import CATEGORIES, DIAGNOSTIC_TOOLS, RULES, SYMPTOMS
from backend.app.models.cloud_repository import SQLiteCloudSyncRepository
from backend.app.models.database import SQLiteDiagnosisRepository
from backend.app.services.github_releases import get_latest_agent_release

SAFE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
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

    cloud_repo = SQLiteCloudSyncRepository(settings.sqlite_path)
    bearer = extract_bearer_token(
        payload.get("auth_header") if isinstance(payload.get("auth_header"), str) else None
    )

    if action == "cloud_auth_register":
        email = str(payload.get("email") or "").strip()
        password = str(payload.get("password") or "")
        display_name = str(payload.get("display_name") or "").strip()
        if not EMAIL_PATTERN.match(email):
            return 422, {"detail": "Format email tidak valid."}
        if len(password) < 8 or len(password) > 128:
            return 422, {"detail": "Kata sandi minimal 8 karakter."}
        try:
            return 201, cloud_repo.register_user(email=email, password=password, display_name=display_name)
        except ValueError as exc:
            return 409, {"detail": str(exc)}

    if action == "cloud_auth_login":
        email = str(payload.get("email") or "").strip()
        password = str(payload.get("password") or "")
        res = cloud_repo.login_user(email=email, password=password)
        if res is None:
            return 401, {"detail": "Email atau kata sandi salah."}
        return 200, res

    if action == "cloud_auth_logout":
        return 200, {"logged_out": cloud_repo.revoke_user_token(bearer)}

    if action == "cloud_auth_me":
        user = cloud_repo.get_user_by_token(bearer)
        if user is None:
            return 401, {"detail": "Autentikasi pengguna diperlukan."}
        return 200, {"user": user}

    if action == "cloud_devices_pairing_code":
        user = cloud_repo.get_user_by_token(bearer)
        if user is None:
            return 401, {"detail": "Autentikasi pengguna diperlukan."}
        label = payload.get("device_label")
        clean_label = str(label).strip()[:100] if isinstance(label, str) and label.strip() else None
        return 200, cloud_repo.create_pairing_code(user_id=user["id"], device_label=clean_label)

    if action == "cloud_devices_pair":
        code = str(payload.get("pairing_code") or "").strip()
        if len(code) < 4:
            return 422, {"detail": "Kode pairing tidak valid."}
        paired = cloud_repo.pair_device_with_code(pairing_code=code, device_payload=payload)
        if paired is None:
            return 401, {"detail": "Kode pairing tidak valid, sudah digunakan, atau kedaluwarsa."}
        return 200, paired

    if action == "cloud_devices_register":
        user = cloud_repo.get_user_by_token(bearer)
        device = cloud_repo.get_device_by_token(bearer)
        device_id = str(payload.get("device_id") or "")
        if not device_id:
            return 422, {"detail": "device_id wajib disertakan."}
        if user is not None:
            owner_user_id = user["id"]
        elif device is not None:
            if device["id"] != device_id:
                return 403, {"detail": "Perangkat tidak berwenang memperbarui perangkat lain."}
            owner_user_id = device["user_id"]
        else:
            return 401, {"detail": "Autentikasi diperlukan."}
        updated = cloud_repo.update_device_registration(owner_user_id, device_id, payload)
        if updated is None:
            return 404, {"detail": "Perangkat tidak ditemukan."}
        return 200, {"device": updated}

    if action == "cloud_devices_list":
        user = cloud_repo.get_user_by_token(bearer)
        if user is None:
            return 401, {"detail": "Autentikasi pengguna diperlukan."}
        return 200, {"devices": cloud_repo.list_user_devices(user["id"])}

    if action == "cloud_devices_disconnect":
        user = cloud_repo.get_user_by_token(bearer)
        device = cloud_repo.get_device_by_token(bearer)
        req_device_id = payload.get("device_id")
        if user is not None:
            if not isinstance(req_device_id, str) or not req_device_id:
                return 422, {"detail": "device_id wajib disertakan."}
            ok = cloud_repo.disconnect_device(req_device_id, user["id"])
            if not ok:
                return 404, {"detail": "Perangkat tidak ditemukan atau sudah diputus."}
            return 200, {"disconnected": True, "device_id": req_device_id}
        if device is not None:
            target_id = str(req_device_id or device["id"])
            if target_id != device["id"]:
                return 403, {"detail": "Perangkat tidak dapat memutus perangkat lain."}
            cloud_repo.disconnect_device(device["id"], device["user_id"])
            return 200, {"disconnected": True, "device_id": device["id"]}
        return 401, {"detail": "Autentikasi diperlukan."}

    if action == "cloud_diagnoses_create":
        device = cloud_repo.get_device_by_token(bearer)
        if device is None:
            return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
        body = payload.get("body")
        if not isinstance(body, dict):
            return 422, {"detail": "Payload diagnosis tidak valid."}
        if body.get("consent_granted", True) is not True:
            return 400, {"detail": "Persetujuan pengguna wajib diberikan sebelum sinkronisasi diagnosis."}
        if body.get("device_id") and body.get("device_id") != device["id"]:
            return 403, {"detail": "device_id pada payload tidak cocok dengan kredensial perangkat."}
        diagnosis_id = str(body.get("diagnosis_id") or "")
        if not diagnosis_id:
            return 422, {"detail": "diagnosis_id wajib disertakan."}
        idem_key = str(
            payload.get("idempotency_key") or body.get("idempotency_key") or diagnosis_id
        ).strip()
        saved = cloud_repo.save_synced_diagnosis(device=device, payload=body, idempotency_key=idem_key)
        return 200, {
            "synced": True,
            "id": saved["id"],
            "diagnosis_id": saved["diagnosis_id"],
            "device_id": saved["device_id"],
            "synced_at": saved["synced_at"],
            "duplicate": saved["duplicate"],
        }

    if action == "cloud_diagnoses_list":
        user = cloud_repo.get_user_by_token(bearer)
        if user is None:
            return 401, {"detail": "Autentikasi pengguna diperlukan."}
        dev_id = payload.get("device_id")
        if dev_id and (not isinstance(dev_id, str) or not UUID_PATTERN.match(dev_id)):
            return 400, {"detail": "Format device_id tidak valid."}
        try:
            limit_int = max(1, min(int(payload.get("limit", 30)), 100))
        except (TypeError, ValueError):
            return 422, {"detail": "Parameter limit tidak valid."}
        return 200, {"items": cloud_repo.list_user_diagnoses(user["id"], device_id=dev_id, limit=limit_int)}

    if action == "cloud_diagnoses_detail":
        user = cloud_repo.get_user_by_token(bearer)
        if user is None:
            return 401, {"detail": "Autentikasi pengguna diperlukan."}
        diag_id = str(payload.get("diagnosis_id") or "")
        if not UUID_PATTERN.match(diag_id):
            return 400, {"detail": "Format diagnosis_id tidak valid."}
        rec = cloud_repo.get_user_diagnosis(user["id"], diag_id)
        if rec is None:
            return 404, {"detail": "Hasil diagnosis cloud tidak ditemukan."}
        return 200, rec

    if action == "cloud_sync_status":
        user = cloud_repo.get_user_by_token(bearer)
        if user is not None:
            summary = cloud_repo.get_sync_status_for_user(user["id"])
            summary["scope"] = "user"
            return 200, summary
        device = cloud_repo.get_device_by_token(bearer)
        if device is not None:
            return 200, {
                "scope": "device",
                "device": device,
                "last_synced_at": device.get("last_sync_at"),
            }
        return 401, {"detail": "Autentikasi pengguna atau perangkat diperlukan."}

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
