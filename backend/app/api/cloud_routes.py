"""Router API Cloud Sync FixIt (/api/v1/*).

Menangani autentikasi pengguna, pairing & kepemilikan perangkat Agent, serta
penerimaan/pengambilan diagnosis yang sudah dijalankan secara lokal di Agent
(tanpa menjalankan ulang Forward Chaining di backend cloud).
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status

from backend.app.auth import extract_bearer_token
from backend.app.config import get_settings
from backend.app.models.cloud_repository import SQLiteCloudSyncRepository
from backend.app.schemas.cloud import (
    CreatePairingCodeRequest,
    DeviceDisconnectRequest,
    DevicePairCloudRequest,
    DeviceRegisterUpdateRequest,
    SyncedDiagnosisCreateRequest,
    UserLoginRequest,
    UserRegisterRequest,
)

cloud_router = APIRouter(prefix="/api/v1", tags=["fixit-cloud-sync"])

EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
UUID_REGEX = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def get_cloud_repo() -> SQLiteCloudSyncRepository:
    settings = get_settings()
    return SQLiteCloudSyncRepository(settings.sqlite_path)


def _require_authenticated_user(
    authorization: str | None = Header(default=None),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    user = repo.get_user_by_token(token)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Autentikasi pengguna diperlukan. Silakan login terlebih dahulu.",
        )
    return user


def _require_authenticated_device(
    authorization: str | None = Header(default=None),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    device = repo.get_device_by_token(token)
    if device is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token perangkat tidak valid atau telah dicabut. Lakukan pairing ulang.",
        )
    return device


@cloud_router.post("/auth/register", status_code=status.HTTP_201_CREATED)
def register_user(
    payload: UserRegisterRequest,
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    if not EMAIL_REGEX.match(payload.email):
        raise HTTPException(status_code=422, detail="Format email tidak valid.")
    try:
        return repo.register_user(
            email=payload.email,
            password=payload.password,
            display_name=payload.display_name,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc


@cloud_router.post("/auth/login")
def login_user(
    payload: UserLoginRequest,
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    result = repo.login_user(email=payload.email, password=payload.password)
    if result is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Email atau kata sandi salah.",
        )
    return result


@cloud_router.post("/auth/logout")
def logout_user(
    authorization: str | None = Header(default=None),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    revoked = repo.revoke_user_token(token)
    return {"logged_out": revoked}


@cloud_router.get("/auth/me")
def get_current_user(
    user: dict[str, Any] = Depends(_require_authenticated_user),
) -> dict[str, Any]:
    return {"user": user}


@cloud_router.post("/devices/pairing-code")
def create_device_pairing_code(
    payload: CreatePairingCodeRequest,
    user: dict[str, Any] = Depends(_require_authenticated_user),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    return repo.create_pairing_code(
        user_id=user["id"],
        device_label=payload.device_label,
    )


@cloud_router.post("/auth/device/pair")
def pair_device(
    payload: DevicePairCloudRequest,
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    paired = repo.pair_device_with_code(
        pairing_code=payload.pairing_code,
        device_payload=payload.model_dump(),
    )
    if paired is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Kode pairing tidak valid, sudah digunakan, atau kedaluwarsa.",
        )
    return paired


@cloud_router.post("/devices/register")
def register_or_update_device(
    payload: DeviceRegisterUpdateRequest,
    authorization: str | None = Header(default=None),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    user = repo.get_user_by_token(token)
    device = repo.get_device_by_token(token)

    if user is not None:
        owner_user_id = user["id"]
    elif device is not None:
        if device["id"] != payload.device_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Perangkat tidak berwenang memperbarui perangkat lain.",
            )
        owner_user_id = device["user_id"]
    else:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Autentikasi diperlukan untuk mendaftarkan atau memperbarui perangkat.",
        )

    updated = repo.update_device_registration(
        owner_user_id=owner_user_id,
        device_id=payload.device_id,
        updates=payload.model_dump(exclude_none=True),
    )
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Perangkat tidak ditemukan atau bukan milik akun ini.",
        )
    return {"device": updated}


@cloud_router.get("/devices")
def list_devices(
    user: dict[str, Any] = Depends(_require_authenticated_user),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    return {"devices": repo.list_user_devices(user["id"])}


@cloud_router.post("/devices/disconnect")
def disconnect_device(
    payload: DeviceDisconnectRequest,
    authorization: str | None = Header(default=None),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    user = repo.get_user_by_token(token)
    device = repo.get_device_by_token(token)

    if user is not None:
        if not payload.device_id:
            raise HTTPException(status_code=422, detail="device_id wajib disertakan.")
        disconnected = repo.disconnect_device(
            device_id=payload.device_id,
            owner_user_id=user["id"],
        )
        if not disconnected:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Perangkat tidak ditemukan atau sudah diputus.",
            )
        return {"disconnected": True, "device_id": payload.device_id}

    if device is not None:
        target_id = payload.device_id or device["id"]
        if target_id != device["id"]:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Perangkat tidak dapat memutus perangkat lain.",
            )
        repo.disconnect_device(device_id=device["id"], owner_user_id=device["user_id"])
        return {"disconnected": True, "device_id": device["id"]}

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Autentikasi diperlukan untuk memutus perangkat.",
    )


@cloud_router.post("/diagnoses")
def ingest_local_diagnosis(
    payload: SyncedDiagnosisCreateRequest,
    x_idempotency_key: str | None = Header(default=None),
    device: dict[str, Any] = Depends(_require_authenticated_device),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    if payload.consent_granted is not True:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Persetujuan pengguna wajib diberikan sebelum sinkronisasi diagnosis.",
        )
    if payload.device_id and payload.device_id != device["id"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="device_id pada payload tidak cocok dengan kredensial perangkat.",
        )

    idempotency_key = (x_idempotency_key or payload.idempotency_key or payload.diagnosis_id).strip()
    saved = repo.save_synced_diagnosis(
        device=device,
        payload=payload.model_dump(),
        idempotency_key=idempotency_key,
    )
    return {
        "synced": True,
        "id": saved["id"],
        "diagnosis_id": saved["diagnosis_id"],
        "device_id": saved["device_id"],
        "synced_at": saved["synced_at"],
        "duplicate": saved["duplicate"],
    }


@cloud_router.get("/diagnoses")
def list_cloud_diagnoses(
    device_id: str | None = Query(default=None),
    limit: int = Query(default=30, ge=1, le=100),
    user: dict[str, Any] = Depends(_require_authenticated_user),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    if device_id and not UUID_REGEX.match(device_id):
        raise HTTPException(status_code=400, detail="Format device_id tidak valid.")
    items = repo.list_user_diagnoses(user_id=user["id"], device_id=device_id, limit=limit)
    return {"items": items}


@cloud_router.get("/diagnoses/{diagnosis_id}")
def get_cloud_diagnosis_detail(
    diagnosis_id: str,
    user: dict[str, Any] = Depends(_require_authenticated_user),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    if not UUID_REGEX.match(diagnosis_id):
        raise HTTPException(status_code=400, detail="Format diagnosis_id tidak valid.")
    record = repo.get_user_diagnosis(user_id=user["id"], diagnosis_id=diagnosis_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Hasil diagnosis cloud tidak ditemukan.",
        )
    return record


@cloud_router.get("/sync/status")
def get_cloud_sync_status(
    authorization: str | None = Header(default=None),
    repo: SQLiteCloudSyncRepository = Depends(get_cloud_repo),
) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    user = repo.get_user_by_token(token)
    if user is not None:
        summary = repo.get_sync_status_for_user(user["id"])
        summary["scope"] = "user"
        return summary

    device = repo.get_device_by_token(token)
    if device is not None:
        return {
            "scope": "device",
            "device": device,
            "last_synced_at": device.get("last_sync_at"),
        }

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Autentikasi pengguna atau perangkat diperlukan.",
    )
