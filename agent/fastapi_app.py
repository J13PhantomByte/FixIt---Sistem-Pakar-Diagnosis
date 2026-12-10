"""Aplikasi FastAPI opsional untuk FixIt Diagnostic Agent (digunakan pada build Windows .exe)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Awaitable, Callable

from fastapi import Body, FastAPI, Header, HTTPException, Query, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from agent.collectors.collector import (
    HardwareCollector,
    detect_os_family,
    run_validated_diagnostic_operation,
)
from agent.diagnosis_engine import run_local_diagnosis
from agent.local_store import LocalDiagnosisStore
from agent.security import (
    DEFAULT_SESSION_TTL_SECONDS,
    LocalRateLimiter,
    PairingSessionManager,
    is_local_host_header,
    is_origin_allowed,
)
from agent.sync_client import CloudSyncClient
from agent.version import AGENT_NAME, AGENT_VERSION
from backend.app.knowledge_base.data import KNOWLEDGE_BASE_VERSION


class PairRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    pairing_code: str = Field(..., min_length=4, max_length=16)
    consent_granted: bool


class LocalDiagnoseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    consent_granted: bool = True
    category_id: str | None = None
    symptom_ids: list[str] = Field(default_factory=list, max_length=20)
    sync_immediately: bool = True


def create_agent_fastapi_app(
    collector: HardwareCollector,
    session_manager: PairingSessionManager,
    local_store: LocalDiagnosisStore | None = None,
    sync_client: CloudSyncClient | None = None,
) -> FastAPI:
    active_store = local_store or LocalDiagnosisStore()
    active_sync = sync_client or CloudSyncClient(store=active_store)
    app = FastAPI(
        title=AGENT_NAME,
        version=AGENT_VERSION,
        docs_url=None,
        redoc_url=None,
    )

    rate_limiter = LocalRateLimiter(max_requests=180, window_seconds=60.0)

    def _apply_cors_pna_headers(request: Request, response: Response, include_cors: bool = True) -> None:
        origin = request.headers.get("origin")
        if include_cors and origin and is_origin_allowed(origin):
            response.headers["Access-Control-Allow-Origin"] = origin.strip().rstrip("/")
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
            if request.headers.get("access-control-request-private-network", "").strip().lower() == "true":
                response.headers["Access-Control-Allow-Private-Network"] = "true"
            response.headers["Vary"] = "Origin, Access-Control-Request-Private-Network"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "no-store"

    @app.middleware("http")
    async def security_cors_pna_middleware(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        if not is_local_host_header(request.headers.get("host")):
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"detail": "Header Host tidak valid untuk layanan lokal FixIt Agent."},
                headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
            )

        origin = request.headers.get("origin")
        if origin and not is_origin_allowed(origin):
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"detail": "Origin tidak diizinkan mengakses FixIt Diagnostic Agent."},
                headers={
                    "Vary": "Origin",
                    "X-Content-Type-Options": "nosniff",
                    "Cache-Control": "no-store",
                },
            )

        if request.method == "OPTIONS":
            preflight = Response(status_code=status.HTTP_204_NO_CONTENT)
            _apply_cors_pna_headers(request, preflight)
            preflight.headers["Access-Control-Max-Age"] = "600"
            return preflight

        client_ip = request.client.host if request.client else "127.0.0.1"
        allowed, retry_after = rate_limiter.allow(client_ip)
        if not allowed:
            limited = JSONResponse(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                content={"detail": "Terlalu banyak permintaan ke Agent lokal. Coba lagi sebentar."},
                headers={"Retry-After": str(retry_after)},
            )
            _apply_cors_pna_headers(request, limited)
            return limited

        response = await call_next(request)
        _apply_cors_pna_headers(request, response)
        return response

    def _require_token(authorization: str | None, token_query: str | None) -> str:
        token: str | None = None
        if authorization and authorization.startswith("Bearer "):
            token = authorization[7:].strip()
        elif token_query:
            token = token_query.strip()
        if not session_manager.validate_token(token):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Sesi belum terhubung atau token tidak valid. Lakukan pairing terlebih dahulu.",
            )
        assert token is not None
        return token

    @app.get("/health")
    def health_root() -> dict[str, object]:
        return {
            "status": "ok",
            "service": AGENT_NAME,
            "version": AGENT_VERSION,
            "os_family": detect_os_family(),
            "paired": session_manager.is_paired(),
            "requires_pairing": True,
            "pairing_expires_in_seconds": session_manager.get_pairing_expires_in(),
            "read_only": True,
        }

    @app.get("/api/v1/health")
    def health() -> dict[str, object]:
        sync_summary = active_store.get_sync_summary()
        return {
            "status": "ready",
            "agent_name": AGENT_NAME,
            "agent_version": AGENT_VERSION,
            "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
            "os_family": detect_os_family(),
            "paired": session_manager.is_paired(),
            "cloud_paired": active_sync.is_cloud_paired(),
            "pending_sync_count": sync_summary["unsynced_total"],
            "requires_pairing": True,
            "pairing_expires_in_seconds": session_manager.get_pairing_expires_in(),
            "read_only": True,
        }

    @app.post("/api/v1/pair")
    def pair(payload: PairRequest, request: Request) -> dict[str, object]:
        origin = request.headers.get("origin")
        ok, code, message, token = session_manager.pair(
            submitted_code=payload.pairing_code,
            consent_granted=payload.consent_granted,
            origin=origin,
        )
        if not ok:
            raise HTTPException(status_code=code, detail=message)
        return {
            "connected": True,
            "message": message,
            "session_token": token,
            "expires_in_seconds": int(DEFAULT_SESSION_TTL_SECONDS),
            "agent_version": AGENT_VERSION,
            "os_family": detect_os_family(),
        }

    @app.get("/system-info")
    @app.get("/api/v1/telemetry")
    def telemetry(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        return collector.collect(force_refresh=False).to_dict()

    @app.get("/api/v1/stream")
    async def stream_telemetry(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> StreamingResponse:
        active_token = _require_token(authorization, token)

        async def event_generator() -> AsyncGenerator[str, None]:
            while session_manager.validate_token(active_token):
                snapshot = collector.collect(force_refresh=False).to_dict()
                yield f"event: telemetry\ndata: {json.dumps(snapshot, ensure_ascii=False)}\n\n"
                await asyncio.sleep(2.5)

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    @app.post("/diagnostics")
    def run_diagnostics(
        payload: dict[str, object] = Body(default_factory=dict),
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        op_ok, op_status, op_payload = run_validated_diagnostic_operation(collector, payload)
        if not op_ok:
            raise HTTPException(status_code=op_status, detail=op_payload.get("detail"))
        return op_payload

    @app.get("/api/v1/sync-status")
    def sync_status(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        creds = active_sync.get_paired_credentials()
        return {
            "cloud_paired": creds is not None,
            "device_id": creds.get("device_id") if creds else None,
            "device_name": creds.get("device_name") if creds else None,
            "cloud_api_url": creds.get("cloud_api_url") if creds else None,
            "agent_version": AGENT_VERSION,
            "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
            "summary": active_store.get_sync_summary(),
            "recent_records": [
                {
                    "diagnosis_id": item["diagnosis_id"],
                    "sync_status": item["sync_status"],
                    "retry_count": item["retry_count"],
                    "last_error": item["last_error"],
                    "created_at": item["created_at"],
                    "synced_at": item["synced_at"],
                    "top_conclusion": item["payload"].get("top_conclusion"),
                    "highest_match_pct": item["payload"].get("highest_match_pct", 0.0),
                }
                for item in active_store.list_diagnoses(limit=20)
            ],
        }

    @app.post("/api/v1/scan")
    def scan(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        snapshot = collector.collect(force_refresh=True).to_dict()
        return {"consent_granted": True, "snapshot": snapshot}

    @app.post("/api/v1/diagnose")
    def diagnose_locally(
        payload: LocalDiagnoseRequest,
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        if not payload.consent_granted:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Persetujuan pengguna wajib diberikan sebelum diagnosis lokal.",
            )
        snapshot = collector.collect(force_refresh=True).to_dict()
        creds = active_sync.get_paired_credentials()
        diagnosis = run_local_diagnosis(
            telemetry=snapshot,
            user_symptom_ids=payload.symptom_ids,
            category_id=payload.category_id,
            device_id=creds.get("device_id") if creds else None,
            consent_granted=True,
        )
        stored = active_store.save_diagnosis(diagnosis)
        sync_report = None
        if payload.sync_immediately and creds:
            sync_report = active_sync.flush_pending(limit=5)
            refreshed = active_store.get_diagnosis(diagnosis["diagnosis_id"])
            if refreshed:
                stored = refreshed
        return {
            "diagnosis": diagnosis,
            "sync_status": stored["sync_status"],
            "sync_report": sync_report,
        }

    @app.post("/api/v1/cloud/sync")
    def trigger_cloud_sync(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        return active_sync.flush_pending(limit=20, force_retry_failed=True)

    @app.post("/api/v1/disconnect")
    def disconnect(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        session_manager.disconnect(regenerate_code=False)
        return {"connected": False, "message": "Sesi Agent diputus."}

    return app
