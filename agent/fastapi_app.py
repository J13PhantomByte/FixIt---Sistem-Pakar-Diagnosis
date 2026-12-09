"""Aplikasi FastAPI opsional untuk FixIt Diagnostic Agent (digunakan pada build Windows .exe)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator

from fastapi import FastAPI, Header, HTTPException, Query, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from agent.collectors.collector import HardwareCollector, detect_os_family
from agent.security import PairingSessionManager, get_allowed_origins
from agent.version import AGENT_NAME, AGENT_VERSION


class PairRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    pairing_code: str = Field(..., min_length=4, max_length=16)
    consent_granted: bool


def create_agent_fastapi_app(
    collector: HardwareCollector,
    session_manager: PairingSessionManager,
) -> FastAPI:
    app = FastAPI(
        title=AGENT_NAME,
        version=AGENT_VERSION,
        docs_url=None,
        redoc_url=None,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(get_allowed_origins()),
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization"],
    )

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

    @app.get("/api/v1/health")
    def health() -> dict[str, object]:
        return {
            "status": "ready",
            "agent_name": AGENT_NAME,
            "agent_version": AGENT_VERSION,
            "os_family": detect_os_family(),
            "paired": session_manager.is_paired(),
            "requires_pairing": True,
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
            "agent_version": AGENT_VERSION,
            "os_family": detect_os_family(),
        }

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

    @app.post("/api/v1/scan")
    def scan(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        snapshot = collector.collect(force_refresh=True).to_dict()
        return {"consent_granted": True, "snapshot": snapshot}

    @app.post("/api/v1/disconnect")
    def disconnect(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> dict[str, object]:
        _require_token(authorization, token)
        session_manager.disconnect(regenerate_code=False)
        return {"connected": False, "message": "Sesi Agent diputus."}

    return app
