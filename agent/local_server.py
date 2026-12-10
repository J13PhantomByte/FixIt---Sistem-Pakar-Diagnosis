"""Server HTTP/SSE lokal berbasis stdlib Python untuk FixIt Diagnostic Agent."""

from __future__ import annotations

import json
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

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

MAX_PAIR_BODY_BYTES = 16384


class AgentHttpServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        collector: HardwareCollector,
        session_manager: PairingSessionManager,
        local_store: LocalDiagnosisStore | None = None,
        sync_client: CloudSyncClient | None = None,
    ) -> None:
        self.collector = collector
        self.session_manager = session_manager
        self.local_store = local_store or LocalDiagnosisStore()
        self.sync_client = sync_client or CloudSyncClient(store=self.local_store)
        self.rate_limiter = LocalRateLimiter(max_requests=180, window_seconds=60.0)
        super().__init__(server_address, AgentRequestHandler)


class AgentRequestHandler(BaseHTTPRequestHandler):
    server: AgentHttpServer

    def log_message(self, format: str, *args: Any) -> None:
        # Hindari mencetak token atau detail sensitif ke stdout
        return

    def _apply_cors_and_security_headers(self, include_cors: bool = True) -> None:
        origin = self.headers.get("Origin")
        if include_cors and origin and is_origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin.strip().rstrip("/"))
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            if self.headers.get("Access-Control-Request-Private-Network", "").strip().lower() == "true":
                self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Vary", "Origin, Access-Control-Request-Private-Network")
        elif origin:
            self.send_header("Vary", "Origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")

    def _send_json(
        self,
        status_code: int,
        payload: dict[str, Any],
        extra_headers: dict[str, str] | None = None,
        include_cors: bool = True,
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self._apply_cors_and_security_headers(include_cors=include_cors)
        if extra_headers:
            for key, val in extra_headers.items():
                self.send_header(key, val)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _validate_request_security(self, check_rate_limit: bool = True) -> bool:
        expected_port = self.server.server_address[1]
        if not is_local_host_header(self.headers.get("Host"), expected_port=expected_port):
            self._drain_small_body()
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"detail": "Header Host tidak valid untuk layanan lokal FixIt Agent."},
                include_cors=False,
            )
            return False

        origin = self.headers.get("Origin")
        if origin and not is_origin_allowed(origin):
            self._drain_small_body()
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"detail": "Origin tidak diizinkan mengakses FixIt Diagnostic Agent."},
                include_cors=False,
            )
            return False

        if check_rate_limit:
            client_ip = self.client_address[0] if self.client_address else "127.0.0.1"
            allowed, retry_after = self.server.rate_limiter.allow(client_ip)
            if not allowed:
                self._drain_small_body()
                self._send_json(
                    HTTPStatus.TOO_MANY_REQUESTS,
                    {"detail": "Terlalu banyak permintaan ke Agent lokal. Coba lagi sebentar."},
                    extra_headers={"Retry-After": str(retry_after)},
                )
                return False

        return True

    def _extract_token(self, query_params: dict[str, list[str]]) -> str | None:
        auth_header = self.headers.get("Authorization", "")
        if auth_header.startswith("Bearer "):
            return auth_header[7:].strip()
        token_list = query_params.get("token")
        if token_list:
            return token_list[0].strip()
        return None

    def _read_json_body(self) -> tuple[bool, dict[str, Any] | str]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return False, "Header Content-Length tidak valid."
        if length < 0 or length > MAX_PAIR_BODY_BYTES:
            return False, "Ukuran body melebihi batas maksimum."
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            return False, "Format JSON tidak valid."
        if not isinstance(parsed, dict):
            return False, "Body harus berupa objek JSON."
        return True, parsed

    def do_OPTIONS(self) -> None:
        if not self._validate_request_security(check_rate_limit=False):
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self._apply_cors_and_security_headers()
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self) -> None:
        if not self._validate_request_security(check_rate_limit=True):
            return

        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "status": "ok",
                    "service": AGENT_NAME,
                    "version": AGENT_VERSION,
                    "os_family": detect_os_family(),
                    "paired": self.server.session_manager.is_paired(),
                    "requires_pairing": True,
                    "pairing_expires_in_seconds": self.server.session_manager.get_pairing_expires_in(),
                    "read_only": True,
                },
            )
            return

        if path == "/api/v1/health":
            sync_summary = self.server.local_store.get_sync_summary()
            self._send_json(
                HTTPStatus.OK,
                {
                    "status": "ready",
                    "agent_name": AGENT_NAME,
                    "agent_version": AGENT_VERSION,
                    "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
                    "os_family": detect_os_family(),
                    "paired": self.server.session_manager.is_paired(),
                    "cloud_paired": self.server.sync_client.is_cloud_paired(),
                    "pending_sync_count": sync_summary["unsynced_total"],
                    "requires_pairing": True,
                    "pairing_expires_in_seconds": self.server.session_manager.get_pairing_expires_in(),
                    "read_only": True,
                },
            )
            return

        token = self._extract_token(query)
        if not self.server.session_manager.validate_token(token):
            self._send_json(
                HTTPStatus.UNAUTHORIZED,
                {"detail": "Sesi belum terhubung atau token tidak valid. Lakukan pairing terlebih dahulu."},
            )
            return

        if path in {"/system-info", "/api/v1/telemetry"}:
            snapshot = self.server.collector.collect(force_refresh=False)
            self._send_json(HTTPStatus.OK, snapshot.to_dict())
            return

        if path == "/api/v1/stream":
            self.send_response(HTTPStatus.OK)
            self._apply_cors_and_security_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            try:
                while self.server.session_manager.validate_token(token):
                    snapshot = self.server.collector.collect(force_refresh=False)
                    event_data = json.dumps(snapshot.to_dict(), ensure_ascii=False)
                    chunk = f"event: telemetry\ndata: {event_data}\n\n".encode("utf-8")
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    time.sleep(2.5)
            except (BrokenPipeError, ConnectionResetError, OSError):
                return
            return

        if path == "/api/v1/sync-status":
            creds = self.server.sync_client.get_paired_credentials()
            self._send_json(
                HTTPStatus.OK,
                {
                    "cloud_paired": creds is not None,
                    "device_id": creds.get("device_id") if creds else None,
                    "device_name": creds.get("device_name") if creds else None,
                    "cloud_api_url": creds.get("cloud_api_url") if creds else None,
                    "agent_version": AGENT_VERSION,
                    "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
                    "summary": self.server.local_store.get_sync_summary(),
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
                        for item in self.server.local_store.list_diagnoses(limit=20)
                    ],
                },
            )
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"detail": "Endpoint Agent tidak ditemukan."})

    def _drain_small_body(self) -> None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return
        if 0 < length <= MAX_PAIR_BODY_BYTES:
            self.rfile.read(length)

    def do_POST(self) -> None:
        if not self._validate_request_security(check_rate_limit=True):
            return

        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        origin = self.headers.get("Origin")

        if path == "/api/v1/pair":
            ok, body_or_err = self._read_json_body()
            if not ok:
                self._send_json(HTTPStatus.BAD_REQUEST, {"detail": body_or_err})
                return
            body = body_or_err
            assert isinstance(body, dict)
            code = str(body.get("pairing_code", ""))
            consent = body.get("consent_granted") is True
            paired_ok, status_code, message, token = self.server.session_manager.pair(
                submitted_code=code,
                consent_granted=consent,
                origin=origin,
            )
            if not paired_ok:
                self._send_json(status_code, {"detail": message})
                return
            self._send_json(
                HTTPStatus.OK,
                {
                    "connected": True,
                    "message": message,
                    "session_token": token,
                    "expires_in_seconds": int(DEFAULT_SESSION_TTL_SECONDS),
                    "agent_version": AGENT_VERSION,
                    "os_family": detect_os_family(),
                },
            )
            return

        token = self._extract_token(query)
        if not self.server.session_manager.validate_token(token):
            self._drain_small_body()
            self._send_json(
                HTTPStatus.UNAUTHORIZED,
                {"detail": "Sesi belum terhubung atau token tidak valid."},
            )
            return

        if path == "/diagnostics":
            ok, body_or_err = self._read_json_body()
            if not ok:
                self._send_json(HTTPStatus.BAD_REQUEST, {"detail": body_or_err})
                return
            assert isinstance(body_or_err, dict)
            op_ok, op_status, op_payload = run_validated_diagnostic_operation(
                self.server.collector, body_or_err
            )
            self._send_json(op_status if not op_ok else HTTPStatus.OK, op_payload)
            return

        if path == "/api/v1/scan":
            self._drain_small_body()
            snapshot = self.server.collector.collect(force_refresh=True)
            self._send_json(
                HTTPStatus.OK,
                {
                    "consent_granted": True,
                    "snapshot": snapshot.to_dict(),
                },
            )
            return

        if path == "/api/v1/diagnose":
            ok, body_or_err = self._read_json_body()
            if not ok:
                self._send_json(HTTPStatus.BAD_REQUEST, {"detail": body_or_err})
                return
            assert isinstance(body_or_err, dict)
            consent = body_or_err.get("consent_granted", True) is True
            if not consent:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"detail": "Persetujuan pengguna wajib diberikan sebelum diagnosis lokal."},
                )
                return
            raw_symptoms = body_or_err.get("symptom_ids")
            symptom_ids = (
                [str(item) for item in raw_symptoms]
                if isinstance(raw_symptoms, list)
                else None
            )
            category_id = (
                str(body_or_err["category_id"])
                if isinstance(body_or_err.get("category_id"), str)
                else None
            )
            snapshot = self.server.collector.collect(force_refresh=True)
            creds = self.server.sync_client.get_paired_credentials()
            diagnosis = run_local_diagnosis(
                telemetry=snapshot.to_dict(),
                user_symptom_ids=symptom_ids,
                category_id=category_id,
                device_id=creds.get("device_id") if creds else None,
                consent_granted=True,
            )
            stored = self.server.local_store.save_diagnosis(diagnosis)
            sync_report = None
            if body_or_err.get("sync_immediately", True) is True and creds:
                sync_report = self.server.sync_client.flush_pending(limit=5)
                refreshed = self.server.local_store.get_diagnosis(diagnosis["diagnosis_id"])
                if refreshed:
                    stored = refreshed
            self._send_json(
                HTTPStatus.OK,
                {
                    "diagnosis": diagnosis,
                    "sync_status": stored["sync_status"],
                    "sync_report": sync_report,
                },
            )
            return

        if path == "/api/v1/cloud/sync":
            self._drain_small_body()
            report = self.server.sync_client.flush_pending(limit=20, force_retry_failed=True)
            self._send_json(HTTPStatus.OK, report)
            return

        if path == "/api/v1/disconnect":
            self._drain_small_body()
            self.server.session_manager.disconnect(regenerate_code=False)
            self._send_json(HTTPStatus.OK, {"connected": False, "message": "Sesi Agent diputus."})
            return

        self._drain_small_body()
        self._send_json(HTTPStatus.NOT_FOUND, {"detail": "Endpoint Agent tidak ditemukan."})
