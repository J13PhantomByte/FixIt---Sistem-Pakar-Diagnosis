"""Klien Cloud HTTPS untuk FixIt Diagnostic Agent (Supabase Edge Functions).

Berkomunikasi eksklusif melalui koneksi HTTPS keluar (outbound) menggunakan `httpx`
(dengan connection pooling, verifikasi TLS ketat, dan timeout eksplisit) tanpa pernah
membuka server HTTP lokal atau port mendengarkan pada komputer pengguna.
"""

from __future__ import annotations

import json
import logging
import re
import ssl
from typing import Any, Callable
import urllib.error
from urllib.parse import urlparse
import urllib.request
import uuid

from agent.config import (
    DEFAULT_WEB_DASHBOARD_URL,
    is_safe_public_key,
    resolve_cloud_config,
    validate_publishable_key,
)
from agent.credentials import AgentCredentialStore
from agent.local_store import LocalDiagnosisStore
from agent.version import AGENT_VERSION

try:
    import httpx  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - fallback stdlib saat httpx tidak terpasang
    httpx = None  # type: ignore[assignment]

DEFAULT_CLOUD_API_URL = resolve_cloud_config()["supabase_url"]

_SECRET_PATTERN = re.compile(
    r"("
    r"fxt_dev_[A-Za-z0-9_-]+"
    r"|fxt_claim_[A-Za-z0-9_-]+"
    r"|fxt_guest_[A-Za-z0-9_-]+"
    r"|sb_publishable_[A-Za-z0-9._-]+"
    r"|sb_secret_[A-Za-z0-9._-]+"
    r"|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"
    r"|Bearer\s+[A-Za-z0-9._-]+"
    r"|apikey\s*[:=]\s*[^\s,;\"'}]+"
    r")",
    re.IGNORECASE,
)
_SENSITIVE_FIELD_NAMES = {
    "device_token",
    "token",
    "claim_token",
    "guest_session_token",
    "access_token",
    "refresh_token",
    "authorization",
    "apikey",
    "api_key",
    "publishable_key",
    "supabase_publishable_key",
    "service_role_key",
    "secret",
    "password",
    "credential_hash",
    "token_hash",
    "pairing_code",
}
_SAFE_RESPONSE_HEADERS = ("sb-error-code", "sb-request-id", "x-sb-edge-region", "retry-after")
_SQLSTATE_RE = re.compile(r"^[0-9A-Z]{5}$")

_logger = logging.getLogger("fixit.agent.sync")

TransportFn = Callable[
    [str, str, dict[str, str], dict[str, Any] | None, float],
    tuple[int, dict[str, Any]],
]


class CloudConfigurationError(ValueError):
    """Dilempar ketika URL proyek Supabase atau publishable key tidak valid atau belum dikonfigurasi."""

    def __init__(self, message: str, *, operation: str = "config_validation") -> None:
        self.operation = operation
        self.stage = "configuration"
        self.safe_message = redact_secrets(message)
        super().__init__(self.safe_message)


class CloudSyncError(RuntimeError):
    """Base error terstruktur untuk seluruh kegagalan komunikasi cloud FixIt (tanpa membocorkan kredensial)."""

    default_stage = "edge_function_execution"

    def __init__(
        self,
        message: str,
        *,
        operation: str,
        endpoint: str = "",
        stage: str | None = None,
        http_status: int | None = None,
        supabase_error_code: str | None = None,
        safe_response_body: str = "",
    ) -> None:
        self.operation = operation
        self.endpoint = endpoint
        self.stage = stage or self.default_stage
        self.http_status = http_status
        self.supabase_error_code = supabase_error_code
        self.safe_message = redact_secrets(message)
        self.safe_response_body = redact_secrets(safe_response_body)
        super().__init__(self.format_safe_summary())

    def format_safe_summary(self) -> str:
        parts = [
            f"stage={self.stage}",
            f"op={self.operation}",
        ]
        if self.endpoint:
            parts.append(f"endpoint={self.endpoint}")
        if self.http_status is not None:
            parts.append(f"http={self.http_status}")
        if self.supabase_error_code:
            parts.append(f"code={self.supabase_error_code}")
        parts.append(f"detail={self.safe_message}")
        if self.safe_response_body and self.safe_response_body != "{}":
            parts.append(f"body={self.safe_response_body}")
        return " | ".join(parts)


class CloudNetworkError(CloudSyncError):
    """Kegagalan koneksi jaringan, DNS, TLS, atau timeout menuju Supabase."""

    default_stage = "network_connection"


class CloudAuthenticationError(CloudSyncError):
    """Kegagalan autentikasi publishable key, JWT, atau kredensial perangkat (401/403)."""

    default_stage = "authentication"


class CloudEdgeFunctionError(CloudSyncError):
    """Kegagalan Edge Function Supabase (mis. 404 NOT_FOUND belum di-deploy, 500, 502-504)."""

    default_stage = "edge_function_execution"


class CloudDatabaseError(CloudSyncError):
    """Kegagalan akses basis data PostgreSQL, skema/migrasi belum lengkap, atau kebijakan RLS."""

    default_stage = "database_access"


class CloudRegistrationError(CloudSyncError):
    """Kegagalan logika registrasi atau pairing perangkat (400/422/429)."""

    default_stage = "device_registration"


class DeviceConflictError(CloudRegistrationError):
    """Dilempar ketika device_uuid sudah terdaftar aktif dan ditolak untuk registrasi ulang (409)."""


class CloudResponseSchemaError(CloudSyncError):
    """Respons cloud bukan JSON valid atau tidak menyertakan skema field wajib."""

    default_stage = "response_validation"


def redact_secrets(text: str) -> str:
    """Menyensor token perangkat, claim token, guest token, publishable/secret key, JWT, dan header Bearer."""
    return _SECRET_PATTERN.sub("[REDACTED]", str(text or ""))


def _sanitize_for_log(value: Any, key_hint: str = "") -> Any:
    lowered_key = key_hint.strip().lower()
    if lowered_key in _SENSITIVE_FIELD_NAMES or any(
        marker in lowered_key for marker in ("token", "secret", "password", "apikey", "api_key", "authorization")
    ):
        return "[REDACTED]"
    if isinstance(value, dict):
        return {str(k): _sanitize_for_log(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize_for_log(item, key_hint) for item in value[:20]]
    if isinstance(value, str):
        return redact_secrets(value)
    return value


def redact_response_body(body: Any, max_len: int = 360) -> str:
    """Menyensor seluruh field sensitif dalam body respons JSON untuk kebutuhan logging diagnostik aman."""
    if body is None:
        return ""
    sanitized = _sanitize_for_log(body)
    try:
        rendered = json.dumps(sanitized, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        rendered = redact_secrets(str(sanitized))
    if len(rendered) > max_len:
        return f"{rendered[:max_len]}..."
    return rendered


def format_cloud_exception(exc: BaseException) -> str:
    """Mengembalikan ringkasan diagnostik aman dari exception tanpa mengganti tipe spesifik menjadi RuntimeError."""
    if isinstance(exc, CloudSyncError):
        return f"{type(exc).__name__} ({exc.format_safe_summary()})"
    if isinstance(exc, CloudConfigurationError):
        return f"{type(exc).__name__} (stage={exc.stage} | op={exc.operation} | detail={exc.safe_message})"
    detail = redact_secrets(str(exc))
    if detail:
        return f"{type(exc).__name__}: {detail}"
    return type(exc).__name__


def validate_cloud_base_url(raw_url: str) -> str:
    """Memastikan URL backend cloud Supabase valid dan wajib menggunakan HTTPS."""
    cleaned = str(raw_url or "").strip().rstrip("/")
    if not cleaned:
        raise ValueError(
            "URL Supabase Cloud belum diisi. Gunakan --cloud-url https://<PROJECT-REF>.supabase.co "
            "atau atur variabel lingkungan FIXIT_SUPABASE_URL."
        )
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and host and host not in {"127.0.0.1", "localhost", "::1"}:
        return cleaned
    raise ValueError(
        "URL backend cloud wajib menggunakan HTTPS yang valid (contoh: https://<PROJECT-REF>.supabase.co)."
    )


def normalize_edge_functions_base_url(raw_url: str) -> str:
    """Menormalisasi URL project Supabase menjadi base URL Edge Functions `/functions/v1`."""
    cleaned = validate_cloud_base_url(raw_url)
    parsed = urlparse(cleaned)
    path = parsed.path.rstrip("/")
    if path.endswith("/functions/v1"):
        return cleaned
    if not path:
        return f"{cleaned}/functions/v1"
    return f"{parsed.scheme}://{parsed.netloc}{path}/functions/v1"


def _endpoint_path(url: str) -> str:
    parsed = urlparse(url)
    return parsed.path or url


def compute_poll_backoff(consecutive_errors: int, base_interval_seconds: float = 2.5) -> float:
    """Menghitung jeda polling eksponensial yang ramah jaringan saat koneksi cloud terganggu."""
    if consecutive_errors <= 0:
        return max(2.0, min(base_interval_seconds, 10.0))
    exponent = min(4, consecutive_errors - 1)
    return min(30.0, max(2.5, base_interval_seconds) * (2**exponent))


def _optional_publishable_headers(explicit_key: str | None = None) -> dict[str, str]:
    """Menyiapkan header public `apikey` dari konfigurasi publishable key (bukan service_role key)."""
    key = (
        explicit_key
        if explicit_key is not None
        else resolve_cloud_config().get("supabase_publishable_key", "")
    ).strip()
    if not key or not is_safe_public_key(key):
        return {}
    return {"apikey": key}


def _extract_safe_headers(raw_headers: Any) -> dict[str, str]:
    extracted: dict[str, str] = {}
    if not raw_headers:
        return extracted
    try:
        items = raw_headers.items()
    except AttributeError:
        return extracted
    for k, v in items:
        lowered = str(k).strip().lower()
        if lowered in _SAFE_RESPONSE_HEADERS and isinstance(v, str) and v.strip():
            extracted[lowered] = redact_secrets(v.strip())
    return extracted


def _stdlib_https_transport_with_meta(
    url: str,
    method: str,
    headers: dict[str, str],
    body: dict[str, Any] | None,
    timeout: float,
) -> tuple[int, dict[str, Any], dict[str, str]]:
    if not url.startswith("https://"):
        raise ValueError("Hanya koneksi HTTPS yang diizinkan.")
    encoded = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url=url, data=encoded, headers=headers, method=method)
    context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=context) as resp:
            raw_text = resp.read().decode("utf-8", errors="replace")
            safe_headers = _extract_safe_headers(resp.headers)
            if not raw_text.strip():
                return int(resp.status), {}, safe_headers
            try:
                parsed = json.loads(raw_text)
            except json.JSONDecodeError as exc:
                raise CloudResponseSchemaError(
                    f"Respons server bukan JSON yang valid ({type(exc).__name__}).",
                    operation="http_response_parse",
                    endpoint=_endpoint_path(url),
                    http_status=int(resp.status),
                    safe_response_body=redact_secrets(raw_text[:240]),
                ) from exc
            if not isinstance(parsed, dict):
                raise CloudResponseSchemaError(
                    "Format JSON respons server harus berupa objek.",
                    operation="http_response_parse",
                    endpoint=_endpoint_path(url),
                    http_status=int(resp.status),
                    safe_response_body=redact_response_body(parsed),
                )
            return int(resp.status), parsed, safe_headers
    except urllib.error.HTTPError as exc:
        raw_err = exc.read().decode("utf-8", errors="replace")
        safe_headers = _extract_safe_headers(exc.headers)
        try:
            parsed_err = json.loads(raw_err)
        except json.JSONDecodeError:
            parsed_err = {"detail": raw_err or f"HTTP {exc.code}"}
        return (
            int(exc.code),
            parsed_err if isinstance(parsed_err, dict) else {"detail": str(parsed_err)},
            safe_headers,
        )


def _stdlib_https_transport(
    url: str,
    method: str,
    headers: dict[str, str],
    body: dict[str, Any] | None,
    timeout: float,
) -> tuple[int, dict[str, Any]]:
    status_code, parsed, _ = _stdlib_https_transport_with_meta(url, method, headers, body, timeout)
    return status_code, parsed


def _classify_http_error(
    *,
    operation: str,
    endpoint: str,
    status_code: int,
    resp_body: dict[str, Any],
    resp_headers: dict[str, str],
) -> CloudSyncError:
    nested_err = resp_body.get("error") if isinstance(resp_body.get("error"), dict) else {}
    supabase_code_raw = (
        resp_headers.get("sb-error-code")
        or nested_err.get("code")
        or resp_body.get("code")
        or resp_body.get("pg_code")
        or resp_body.get("error_code")
        or (resp_body.get("error") if isinstance(resp_body.get("error"), str) else "")
        or ""
    )
    supabase_code = redact_secrets(str(supabase_code_raw).strip()) or None
    raw_detail = (
        nested_err.get("message")
        or resp_body.get("detail")
        or resp_body.get("message")
        or resp_body.get("error_description")
        or resp_body.get("hint")
        or f"Permintaan cloud gagal dengan HTTP {status_code}."
    )
    safe_message = redact_secrets(str(raw_detail).strip())
    safe_body = redact_response_body(resp_body)
    code_upper = (supabase_code or "").upper()
    msg_lower = safe_message.lower()
    body_stage = str(resp_body.get("stage") or "").strip().lower()

    if status_code == 409:
        return DeviceConflictError(
            safe_message or "Perangkat dengan UUID ini sudah terdaftar aktif.",
            operation=operation,
            endpoint=endpoint,
            http_status=status_code,
            supabase_error_code=supabase_code,
            safe_response_body=safe_body,
        )

    is_db_code = (
        body_stage == "database"
        or code_upper.startswith("PGRST")
        or code_upper.startswith("DB_")
        or bool(_SQLSTATE_RE.match(code_upper))
    )
    is_db_text = any(
        marker in msg_lower
        for marker in (
            "basis data",
            "database",
            "schema cache",
            "permission denied for table",
            "row-level security",
            "violates ",
        )
    )
    if is_db_code or (status_code >= 500 and is_db_text):
        return CloudDatabaseError(
            safe_message,
            operation=operation,
            endpoint=endpoint,
            http_status=status_code,
            supabase_error_code=supabase_code,
            safe_response_body=safe_body,
        )

    is_auth_code = code_upper in {
        "UNAUTHORIZED_MISSING_API_KEY",
        "UNAUTHORIZED_INVALID_API_KEY",
        "INVALID_JWT",
    }
    if status_code in {401, 403} or is_auth_code:
        hint = safe_message
        if code_upper == "UNAUTHORIZED_INVALID_API_KEY" or "invalid api key" in msg_lower:
            hint = f"{safe_message} (Periksa kecocokan publishable key dengan project Supabase)."
        elif code_upper == "UNAUTHORIZED_MISSING_API_KEY" or "no api key found" in msg_lower:
            hint = f"{safe_message} (Header apikey tidak ditemukan oleh gateway Supabase)."
        return CloudAuthenticationError(
            hint,
            operation=operation,
            endpoint=endpoint,
            http_status=status_code,
            supabase_error_code=supabase_code,
            safe_response_body=safe_body,
        )

    if (
        status_code == 404
        or code_upper == "NOT_FOUND"
        or "requested function was not found" in msg_lower
        or status_code in {500, 502, 503, 504}
    ):
        detail = safe_message
        if status_code == 404 and (code_upper == "NOT_FOUND" or "requested function was not found" in msg_lower):
            detail = (
                f"{safe_message} (Edge Function '{endpoint}' belum ter-deploy pada project Supabase ini)"
            )
        return CloudEdgeFunctionError(
            detail,
            operation=operation,
            endpoint=endpoint,
            http_status=status_code,
            supabase_error_code=supabase_code,
            safe_response_body=safe_body,
        )

    if operation in {"register_anonymous_device", "pair_device"}:
        return CloudRegistrationError(
            safe_message,
            operation=operation,
            endpoint=endpoint,
            http_status=status_code,
            supabase_error_code=supabase_code,
            safe_response_body=safe_body,
        )

    return CloudEdgeFunctionError(
        safe_message,
        operation=operation,
        endpoint=endpoint,
        http_status=status_code,
        supabase_error_code=supabase_code,
        safe_response_body=safe_body,
    )


class CloudSyncClient:
    """Klien HTTPS persisten untuk pairing, registrasi zero-config, heartbeat, job polling, dan pengiriman hasil ke Supabase."""

    def __init__(
        self,
        store: LocalDiagnosisStore | None = None,
        credential_store: AgentCredentialStore | None = None,
        transport: TransportFn | None = None,
        timeout_seconds: float = 12.0,
        supabase_publishable_key: str | None = None,
    ) -> None:
        self.store = store or LocalDiagnosisStore()
        self.credential_store = credential_store or AgentCredentialStore()
        self._custom_transport = transport
        self._explicit_publishable_key = supabase_publishable_key
        self.timeout_seconds = max(3.0, float(timeout_seconds))
        self._httpx_client: Any = None

        if self._custom_transport is None and httpx is not None:
            self._httpx_client = httpx.Client(
                verify=True,
                follow_redirects=False,
                timeout=httpx.Timeout(
                    connect=5.0,
                    read=self.timeout_seconds,
                    write=10.0,
                    pool=5.0,
                ),
                limits=httpx.Limits(max_connections=6, max_keepalive_connections=3),
                headers={"User-Agent": f"FixIt-Diagnostic-Agent/{AGENT_VERSION}"},
            )

    def close(self) -> None:
        if self._httpx_client is not None:
            try:
                self._httpx_client.close()
            except Exception:
                pass
            self._httpx_client = None

    def _resolve_publishable_key(self) -> str:
        raw = (
            self._explicit_publishable_key
            if self._explicit_publishable_key is not None
            else resolve_cloud_config().get("supabase_publishable_key", "")
        )
        return str(raw or "").strip()

    def _publishable_headers(self, *, operation: str, required: bool = True) -> dict[str, str]:
        raw_key = self._resolve_publishable_key()
        if required:
            try:
                valid_key = validate_publishable_key(raw_key)
                return {"apikey": valid_key}
            except ValueError as exc:
                raise CloudConfigurationError(str(exc), operation=operation) from exc
        return _optional_publishable_headers(raw_key)

    def _request_with_meta(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: dict[str, Any] | None,
        *,
        operation: str,
        timeout: float | None = None,
    ) -> tuple[int, dict[str, Any], dict[str, str]]:
        effective_timeout = timeout or self.timeout_seconds
        endpoint = _endpoint_path(url)

        if self._custom_transport is not None:
            try:
                status_code, parsed = self._custom_transport(url, method, headers, body, effective_timeout)
            except CloudSyncError:
                raise
            except (TimeoutError, ConnectionError, OSError) as exc:
                err = CloudNetworkError(
                    redact_secrets(str(exc)) or type(exc).__name__,
                    operation=operation,
                    endpoint=endpoint,
                )
                _logger.warning("Kegagalan koneksi cloud: %s", err.format_safe_summary())
                raise err from exc
            if not isinstance(parsed, dict):
                raise CloudResponseSchemaError(
                    "Format respons server harus berupa objek JSON.",
                    operation=operation,
                    endpoint=endpoint,
                    http_status=int(status_code),
                    safe_response_body=redact_response_body(parsed),
                )
            return int(status_code), parsed, {}

        if not url.startswith("https://"):
            raise CloudConfigurationError(
                "Koneksi cloud non-HTTPS ditolak oleh Agent.",
                operation=operation,
            )

        if self._httpx_client is not None and httpx is not None:
            try:
                resp = self._httpx_client.request(
                    method=method,
                    url=url,
                    headers=headers,
                    json=body,
                    timeout=effective_timeout,
                )
            except httpx.TimeoutException as exc:
                err = CloudNetworkError(
                    f"Timeout koneksi ke cloud ({type(exc).__name__}).",
                    operation=operation,
                    endpoint=endpoint,
                )
                _logger.warning("Kegagalan timeout cloud: %s", err.format_safe_summary())
                raise err from exc
            except httpx.RequestError as exc:
                err = CloudNetworkError(
                    f"Koneksi jaringan gagal ({type(exc).__name__}: {redact_secrets(str(exc))}).",
                    operation=operation,
                    endpoint=endpoint,
                )
                _logger.warning("Kegagalan jaringan cloud: %s", err.format_safe_summary())
                raise err from exc

            safe_headers = _extract_safe_headers(resp.headers)
            if not resp.content:
                return int(resp.status_code), {}, safe_headers
            try:
                parsed = resp.json()
            except ValueError as exc:
                if int(resp.status_code) < 400:
                    raise CloudResponseSchemaError(
                        "Respons sukses server tidak berisi JSON yang valid.",
                        operation=operation,
                        endpoint=endpoint,
                        http_status=int(resp.status_code),
                        safe_response_body=redact_secrets(resp.text[:240]),
                    ) from exc
                parsed = {"detail": resp.text or f"HTTP {resp.status_code}"}
            if not isinstance(parsed, dict):
                if int(resp.status_code) < 400:
                    raise CloudResponseSchemaError(
                        "Format JSON respons server harus berupa objek.",
                        operation=operation,
                        endpoint=endpoint,
                        http_status=int(resp.status_code),
                        safe_response_body=redact_response_body(parsed),
                    )
                parsed = {"data": parsed}
            return int(resp.status_code), parsed, safe_headers

        try:
            return _stdlib_https_transport_with_meta(url, method, headers, body, effective_timeout)
        except CloudSyncError:
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError, ssl.SSLError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            err = CloudNetworkError(
                f"Koneksi jaringan gagal ({type(exc).__name__}: {redact_secrets(str(reason))}).",
                operation=operation,
                endpoint=endpoint,
            )
            _logger.warning("Kegagalan jaringan stdlib: %s", err.format_safe_summary())
            raise err from exc

    def _request(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: dict[str, Any] | None,
        timeout: float | None = None,
    ) -> tuple[int, dict[str, Any]]:
        status_code, parsed, _ = self._request_with_meta(
            url,
            method,
            headers,
            body,
            operation="http_request",
            timeout=timeout,
        )
        return status_code, parsed

    def get_paired_credentials(self) -> dict[str, Any] | None:
        return self.credential_store.load()

    def is_cloud_paired(self) -> bool:
        return self.get_paired_credentials() is not None

    def _device_headers(
        self,
        creds: dict[str, Any],
        idempotency_key: str | None = None,
        *,
        operation: str = "device_request",
        require_publishable_key: bool = False,
        correlation_id: str | None = None,
    ) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {creds['device_token']}",
            "X-Correlation-Id": correlation_id or f"agt_{uuid.uuid4().hex[:12]}",
            **self._publishable_headers(operation=operation, required=require_publishable_key),
        }
        if idempotency_key:
            headers["X-Idempotency-Key"] = idempotency_key
        return headers

    def pair_device(
        self,
        pairing_code: str,
        device_info: dict[str, Any],
        cloud_api_url: str = DEFAULT_CLOUD_API_URL,
        device_name: str | None = None,
    ) -> dict[str, Any]:
        """Menukarkan kode pairing 1x pakai dari website menjadi device_id + device_token via `agent-pair`."""
        operation = "pair_device"
        edge_base = normalize_edge_functions_base_url(cloud_api_url)
        clean_code = pairing_code.strip().upper()
        if not clean_code or len(clean_code) < 4:
            raise ValueError("Kode pairing tidak valid atau kosong.")

        payload = {
            "pairing_code": clean_code,
            "device_name": device_name or device_info.get("hostname") or "FixIt Windows PC",
            "os_family": device_info.get("os_family", "windows"),
            "os_name": device_info.get("os_name", "Windows"),
            "operating_system": device_info.get("os_name", "Windows"),
            "os_version": device_info.get("os_version", ""),
            "architecture": device_info.get("architecture", "AMD64"),
            "hostname": device_info.get("hostname", "unknown-host"),
            "processor_name": device_info.get("processor_name") or "",
            "agent_version": AGENT_VERSION,
        }
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            **self._publishable_headers(operation=operation, required=True),
        }

        url = f"{edge_base}/agent-pair"
        status_code, resp_body, resp_headers = self._request_with_meta(
            url,
            "POST",
            headers,
            payload,
            operation=operation,
        )
        if status_code not in {200, 201}:
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=resp_body,
                resp_headers=resp_headers,
            )
            _logger.warning("Pairing perangkat gagal: %s", err.format_safe_summary())
            raise err

        device_id = str(resp_body.get("device_id") or "")
        device_token = str(resp_body.get("device_token") or "")
        if not device_id or not device_token:
            err = CloudResponseSchemaError(
                "Respons pairing cloud tidak menyertakan device_id atau device_token.",
                operation=operation,
                endpoint=_endpoint_path(url),
                http_status=status_code,
                safe_response_body=redact_response_body(resp_body),
            )
            _logger.warning("Skema respons pairing tidak lengkap: %s", err.format_safe_summary())
            raise err

        backend_used = self.credential_store.save(
            {
                "device_id": device_id,
                "device_token": device_token,
                "cloud_api_url": edge_base,
                "device_name": resp_body.get("device_name") or payload["device_name"],
                "user_email": resp_body.get("user_email") or "",
                "paired_at": resp_body.get("paired_at") or "",
            }
        )
        return {
            "paired": True,
            "device_id": device_id,
            "device_name": resp_body.get("device_name") or payload["device_name"],
            "cloud_api_url": edge_base,
            "credential_backend": backend_used,
            "poll_interval_seconds": float(resp_body.get("poll_interval_seconds") or 2.5),
            "heartbeat_interval_seconds": float(resp_body.get("heartbeat_interval_seconds") or 20.0),
        }

    def register_anonymous_device(
        self,
        device_uuid: str,
        device_info: dict[str, Any],
        cloud_api_url: str | None = None,
        device_name: str | None = None,
        telemetry_snapshot: dict[str, Any] | None = None,
        issue_claim_token: bool = True,
    ) -> dict[str, Any]:
        """Mendaftarkan perangkat secara otomatis (zero-config) via `agent-register-anonymous-device`."""
        operation = "register_anonymous_device"
        resolved_url = (cloud_api_url or resolve_cloud_config().get("supabase_url") or "").strip()
        edge_base = normalize_edge_functions_base_url(resolved_url)
        clean_uuid = str(device_uuid or "").strip().lower()
        if not clean_uuid:
            raise ValueError("device_uuid wajib diisi untuk registrasi otomatis.")

        payload: dict[str, Any] = {
            "device_uuid": clean_uuid,
            "device_name": device_name or device_info.get("hostname") or "FixIt Device",
            "os_family": device_info.get("os_family", "windows"),
            "os_name": device_info.get("os_name", "Windows"),
            "operating_system": device_info.get("os_name", "Windows"),
            "os_version": device_info.get("os_version", ""),
            "architecture": device_info.get("architecture", "AMD64"),
            "hostname": device_info.get("hostname", "unknown-host"),
            "processor_name": device_info.get("processor_name") or "",
            "agent_version": AGENT_VERSION,
            "issue_claim_token": bool(issue_claim_token),
        }
        if telemetry_snapshot is not None:
            payload["telemetry_snapshot"] = telemetry_snapshot

        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            **self._publishable_headers(operation=operation, required=True),
        }

        url = f"{edge_base}/agent-register-anonymous-device"
        status_code, resp_body, resp_headers = self._request_with_meta(
            url,
            "POST",
            headers,
            payload,
            operation=operation,
        )
        if status_code not in {200, 201}:
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=resp_body,
                resp_headers=resp_headers,
            )
            _logger.warning("Registrasi perangkat gagal: %s", err.format_safe_summary())
            raise err

        device_id = str(resp_body.get("device_id") or "")
        device_token = str(resp_body.get("device_token") or "")
        if not device_id or not device_token:
            err = CloudResponseSchemaError(
                "Respons registrasi perangkat tidak menyertakan device_id atau device_token.",
                operation=operation,
                endpoint=_endpoint_path(url),
                http_status=status_code,
                safe_response_body=redact_response_body(resp_body),
            )
            _logger.warning("Skema respons registrasi tidak valid: %s", err.format_safe_summary())
            raise err

        claim_status = str(resp_body.get("claim_status") or "unclaimed")
        backend_used = self.credential_store.save(
            {
                "device_id": device_id,
                "device_uuid": clean_uuid,
                "device_token": device_token,
                "credential_version": int(resp_body.get("credential_version") or 1),
                "cloud_api_url": edge_base,
                "device_name": resp_body.get("device_name") or payload["device_name"],
                "claim_status": claim_status,
                "user_email": "",
                "paired_at": resp_body.get("paired_at") or "",
            }
        )
        return {
            "registered": True,
            "device_id": device_id,
            "device_uuid": clean_uuid,
            "device_name": resp_body.get("device_name") or payload["device_name"],
            "claim_status": claim_status,
            "claim_token": resp_body.get("claim_token"),
            "claim_expires_at": resp_body.get("claim_expires_at"),
            "cloud_api_url": edge_base,
            "credential_backend": backend_used,
            "poll_interval_seconds": float(resp_body.get("poll_interval_seconds") or 2.5),
            "heartbeat_interval_seconds": float(resp_body.get("heartbeat_interval_seconds") or 20.0),
        }

    def claim_device_with_token(
        self,
        claim_token: str,
        device_uuid: str,
        device_info: dict[str, Any],
        cloud_api_url: str | None = None,
        device_name: str | None = None,
    ) -> dict[str, Any]:
        """Menukarkan claim_token dari website (`fixit://claim?token=...`) via `claim-device`."""
        operation = "claim_device_from_website"
        clean_token = str(claim_token or "").strip()
        if not clean_token.startswith("fxt_claim_") or len(clean_token) < 24:
            raise ValueError("Format token klaim tidak valid.")

        clean_uuid = str(device_uuid or "").strip().lower()
        if not clean_uuid:
            raise ValueError("device_uuid wajib tersedia sebelum klaim perangkat.")

        resolved_url = (cloud_api_url or resolve_cloud_config().get("supabase_url") or "").strip()
        edge_base = normalize_edge_functions_base_url(resolved_url)
        payload: dict[str, Any] = {
            "claim_token": clean_token,
            "device_uuid": clean_uuid,
            "device_name": device_name or device_info.get("hostname") or "FixIt Windows PC",
            "device_info": {
                "os_family": device_info.get("os_family", "windows"),
                "os_name": device_info.get("os_name", "Windows"),
                "os_version": device_info.get("os_version", ""),
                "architecture": device_info.get("architecture", "AMD64"),
                "hostname": device_info.get("hostname", "unknown-host"),
                "processor_name": device_info.get("processor_name") or "",
                "agent_version": AGENT_VERSION,
            },
        }
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-Correlation-Id": f"agt_{uuid.uuid4().hex[:12]}",
            **self._publishable_headers(operation=operation, required=True),
        }
        url = f"{edge_base}/claim-device"
        status_code, resp_body, resp_headers = self._request_with_meta(
            url,
            "POST",
            headers,
            payload,
            operation=operation,
        )
        if status_code not in {200, 201}:
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=resp_body,
                resp_headers=resp_headers,
            )
            _logger.warning("Klaim token dari website gagal: %s", err.format_safe_summary())
            raise err

        data = resp_body.get("data") if isinstance(resp_body.get("data"), dict) else resp_body
        device_id = str(data.get("device_id") or "")
        device_token = str(data.get("device_token") or "")
        if not device_id or not device_token:
            raise CloudResponseSchemaError(
                "Respons claim-device tidak menyertakan device_id atau device_token.",
                operation=operation,
                endpoint=_endpoint_path(url),
                http_status=status_code,
                safe_response_body=redact_response_body(resp_body),
            )

        claim_status = str(data.get("claim_status") or "guest_claimed")
        backend_used = self.credential_store.save(
            {
                "device_id": device_id,
                "device_uuid": clean_uuid,
                "device_token": device_token,
                "credential_version": int(data.get("credential_version") or 1),
                "cloud_api_url": edge_base,
                "device_name": data.get("device_name") or payload["device_name"],
                "claim_status": claim_status,
                "user_email": "",
                "paired_at": data.get("paired_at") or "",
            }
        )
        return {
            "claimed": True,
            "mode": data.get("mode") or "agent_claimed",
            "device_id": device_id,
            "device_uuid": clean_uuid,
            "device_name": data.get("device_name") or payload["device_name"],
            "claim_status": claim_status,
            "credential_backend": backend_used,
            "scan_session_id": data.get("scan_session_id"),
            "scan_job": data.get("scan_job"),
            "poll_interval_seconds": float(data.get("poll_interval_seconds") or 2.5),
            "heartbeat_interval_seconds": float(data.get("heartbeat_interval_seconds") or 20.0),
        }

    def create_claim_token(self) -> dict[str, Any]:
        """Meminta token klaim browser sekali pakai (5 menit) via `agent-create-claim-token`."""
        operation = "create_claim_token"
        creds = self.get_paired_credentials()
        if not creds:
            raise CloudAuthenticationError(
                "Perangkat belum terdaftar ke cloud.",
                operation=operation,
                endpoint="/functions/v1/agent-create-claim-token",
            )
        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        url = f"{edge_base}/agent-create-claim-token"
        status_code, body, resp_headers = self._request_with_meta(
            url,
            "POST",
            self._device_headers(creds, operation=operation, require_publishable_key=True),
            {},
            operation=operation,
        )
        if status_code != 200:
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=body,
                resp_headers=resp_headers,
            )
            _logger.warning("Pembuatan token klaim gagal: %s", err.format_safe_summary())
            raise err
        if not body.get("claim_token"):
            err = CloudResponseSchemaError(
                "Respons pembuatan token klaim tidak menyertakan claim_token.",
                operation=operation,
                endpoint=_endpoint_path(url),
                http_status=status_code,
                safe_response_body=redact_response_body(body),
            )
            _logger.warning("Skema token klaim tidak lengkap: %s", err.format_safe_summary())
            raise err
        return {
            "device_id": str(body.get("device_id") or creds["device_id"]),
            "claim_token": str(body["claim_token"]),
            "expires_at": body.get("expires_at"),
            "expires_in_seconds": int(body.get("expires_in_seconds") or 300),
            "claim_status": str(body.get("claim_status") or creds.get("claim_status") or "unclaimed"),
        }

    def rotate_credential(self) -> dict[str, Any]:
        """Merotasi device_token secara aman via `agent-rotate-credential` dan memperbarui penyimpanan lokal."""
        operation = "rotate_credential"
        creds = self.get_paired_credentials()
        if not creds:
            raise CloudAuthenticationError(
                "Perangkat belum memiliki kredensial aktif.",
                operation=operation,
                endpoint="/functions/v1/agent-rotate-credential",
            )
        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        url = f"{edge_base}/agent-rotate-credential"
        status_code, body, resp_headers = self._request_with_meta(
            url,
            "POST",
            self._device_headers(creds, operation=operation, require_publishable_key=True),
            {},
            operation=operation,
        )
        if status_code != 200:
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=body,
                resp_headers=resp_headers,
            )
            _logger.warning("Rotasi kredensial gagal: %s", err.format_safe_summary())
            raise err
        if not body.get("device_token"):
            err = CloudResponseSchemaError(
                "Respons rotasi kredensial tidak menyertakan device_token baru.",
                operation=operation,
                endpoint=_endpoint_path(url),
                http_status=status_code,
                safe_response_body=redact_response_body(body),
            )
            _logger.warning("Skema rotasi kredensial tidak valid: %s", err.format_safe_summary())
            raise err

        next_version = int(body.get("credential_version") or (int(creds.get("credential_version") or 1) + 1))
        self.credential_store.update_token(str(body["device_token"]), next_version)
        return {
            "rotated": True,
            "device_id": str(body.get("device_id") or creds["device_id"]),
            "credential_version": next_version,
            "rotated_at": body.get("rotated_at"),
        }

    def send_heartbeat(
        self,
        device_info: dict[str, Any] | None = None,
        telemetry_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Mengirim sinyal heartbeat & snapshot telemetri ringkas agar website menampilkan status Online."""
        operation = "send_heartbeat"
        creds = self.get_paired_credentials()
        if not creds:
            return {"ok": False, "revoked": True, "stage": "authentication", "detail": "Perangkat belum dipairing."}

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        info = device_info or {}
        payload: dict[str, Any] = {
            "agent_version": AGENT_VERSION,
            "os_version": info.get("os_version", ""),
            "processor_name": info.get("processor_name") or "",
        }
        if telemetry_snapshot is not None:
            payload["telemetry_snapshot"] = telemetry_snapshot

        url = f"{edge_base}/agent-heartbeat"
        try:
            status_code, body, resp_headers = self._request_with_meta(
                url,
                "POST",
                self._device_headers(creds, operation=operation, require_publishable_key=True),
                payload,
                operation=operation,
            )
        except Exception as exc:
            summary = format_cloud_exception(exc)
            _logger.warning("Heartbeat cloud gagal: %s", summary)
            return {
                "ok": False,
                "revoked": False,
                "stage": getattr(exc, "stage", "network_connection"),
                "detail": summary,
            }
        if status_code == 200:
            return {
                "ok": True,
                "revoked": False,
                "claim_status": str(body.get("claim_status") or creds.get("claim_status") or "unclaimed"),
                "poll_interval_seconds": float(body.get("poll_interval_seconds") or 2.5),
                "heartbeat_interval_seconds": float(body.get("heartbeat_interval_seconds") or 20.0),
                "server_time": body.get("server_time"),
            }
        err = _classify_http_error(
            operation=operation,
            endpoint=_endpoint_path(url),
            status_code=status_code,
            resp_body=body,
            resp_headers=resp_headers,
        )
        _logger.warning("Heartbeat ditolak cloud: %s", err.format_safe_summary())
        return {
            "ok": False,
            "revoked": status_code in {401, 403},
            "stage": err.stage,
            "http_status": status_code,
            "supabase_error_code": err.supabase_error_code,
            "detail": format_cloud_exception(err),
        }

    def poll_next_job(self) -> dict[str, Any]:
        """Mengambil dan mengklaim secara atomik satu diagnosis job 'pending' via `agent-poll-jobs`."""
        operation = "poll_next_job"
        creds = self.get_paired_credentials()
        if not creds:
            return {
                "ok": False,
                "job": None,
                "revoked": True,
                "stage": "authentication",
                "detail": "Perangkat belum dipairing.",
            }

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        url = f"{edge_base}/agent-poll-jobs"
        try:
            status_code, body, resp_headers = self._request_with_meta(
                url,
                "POST",
                self._device_headers(creds, operation=operation, require_publishable_key=True),
                {},
                operation=operation,
            )
        except Exception as exc:
            summary = format_cloud_exception(exc)
            _logger.warning("Poll job cloud gagal: %s", summary)
            return {
                "ok": False,
                "job": None,
                "revoked": False,
                "stage": getattr(exc, "stage", "network_connection"),
                "detail": summary,
            }
        if status_code == 200:
            return {
                "ok": True,
                "revoked": False,
                "job": body.get("job"),
                "poll_interval_seconds": float(body.get("poll_interval_seconds") or 2.5),
            }
        err = _classify_http_error(
            operation=operation,
            endpoint=_endpoint_path(url),
            status_code=status_code,
            resp_body=body,
            resp_headers=resp_headers,
        )
        _logger.warning("Poll job ditolak cloud: %s", err.format_safe_summary())
        return {
            "ok": False,
            "job": None,
            "revoked": status_code in {401, 403},
            "stage": err.stage,
            "http_status": status_code,
            "supabase_error_code": err.supabase_error_code,
            "detail": format_cloud_exception(err),
        }

    def update_job_status(
        self,
        job_id: str,
        status: str,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> bool:
        """Melaporkan transisi status job (`running` / `failed`) via `agent-update-job`."""
        operation = "update_job_status"
        creds = self.get_paired_credentials()
        if not creds:
            return False

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        payload: dict[str, Any] = {"job_id": job_id, "status": status}
        if error_code:
            payload["error_code"] = error_code
        if error_message:
            payload["error_message"] = redact_secrets(error_message)[:500]

        url = f"{edge_base}/agent-update-job"
        try:
            status_code, body, resp_headers = self._request_with_meta(
                url,
                "POST",
                self._device_headers(creds, operation=operation, require_publishable_key=True),
                payload,
                operation=operation,
            )
            if status_code == 200:
                return True
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=body,
                resp_headers=resp_headers,
            )
            _logger.warning("Pembaruan status job gagal: %s", err.format_safe_summary())
            return False
        except Exception as exc:
            _logger.warning("Kesalahan jaringan saat update job %s: %s", job_id, format_cloud_exception(exc))
            return False

    def disconnect_cloud(self, revoke: bool = False) -> dict[str, Any]:
        """Mengirim sinyal putus ke `agent-disconnect`.

        - `revoke=False` (default pada Ctrl+C): menandai perangkat `Offline` tanpa mencabut token.
        - `revoke=True` (--disconnect-cloud): mencabut kredensial permanen di cloud dan menghapus kredensial lokal.
        """
        operation = "disconnect_cloud"
        creds = self.get_paired_credentials()
        if not creds:
            return {"disconnected": True, "revoked": revoke, "remote_acknowledged": False}

        remote_ack = False
        try:
            edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
            url = f"{edge_base}/agent-disconnect"
            status_code, _, _ = self._request_with_meta(
                url,
                "POST",
                self._device_headers(creds, operation=operation, require_publishable_key=False),
                {"device_id": creds["device_id"], "revoke": revoke},
                operation=operation,
                timeout=6.0,
            )
            remote_ack = status_code in {200, 204}
        except Exception as exc:
            _logger.warning("Disconnect cloud gagal dijangkau: %s", format_cloud_exception(exc))
            remote_ack = False

        if revoke:
            self.credential_store.clear()

        return {
            "disconnected": True,
            "revoked": revoke,
            "remote_acknowledged": remote_ack,
        }

    def submit_telemetry(
        self,
        telemetry: dict[str, Any],
        *,
        scan_session_id: str | None = None,
        user_symptoms: list[str] | None = None,
        category_id: str | None = None,
        idempotency_key: str | None = None,
        diagnosis_id: str | None = None,
        consent_granted: bool = True,
    ) -> dict[str, Any]:
        """Mengirim telemetry mentah (`schema_version: 1.0`) ke Edge Function `submit-telemetry`."""
        operation = "submit_telemetry"
        if not consent_granted:
            raise ValueError("Persetujuan pengguna wajib diberikan sebelum mengirim telemetry.")

        creds = self.get_paired_credentials()
        if not creds:
            raise CloudAuthenticationError(
                "Perangkat belum terdaftar ke cloud FixIt.",
                operation=operation,
                endpoint="/functions/v1/submit-telemetry",
            )

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        idem = str(idempotency_key or diagnosis_id or uuid.uuid4())
        payload: dict[str, Any] = {
            "schema_version": "1.0",
            "device_id": creds["device_id"],
            "idempotency_key": idem,
            "consent_granted": True,
            "agent_version": AGENT_VERSION,
            "collected_at": telemetry.get("collected_at") or "",
            "telemetry": telemetry,
        }
        if scan_session_id:
            payload["scan_session_id"] = scan_session_id
        if category_id:
            payload["category_id"] = category_id
        if user_symptoms:
            payload["user_symptoms"] = list(user_symptoms)
        if diagnosis_id:
            payload["diagnosis_id"] = diagnosis_id

        headers = self._device_headers(
            creds,
            idempotency_key=idem,
            operation=operation,
            require_publishable_key=True,
        )
        url = f"{edge_base}/submit-telemetry"
        status_code, body, resp_headers = self._request_with_meta(
            url,
            "POST",
            headers,
            payload,
            operation=operation,
        )
        if status_code not in {200, 201}:
            err = _classify_http_error(
                operation=operation,
                endpoint=_endpoint_path(url),
                status_code=status_code,
                resp_body=body,
                resp_headers=resp_headers,
            )
            _logger.warning("Pengiriman telemetry ke cloud gagal: %s", err.format_safe_summary())
            raise err

        data = body.get("data") if isinstance(body.get("data"), dict) else body
        if not isinstance(data, dict) or not data.get("report_id"):
            raise CloudResponseSchemaError(
                "Respons submit-telemetry tidak menyertakan report_id hasil Forward Chaining.",
                operation=operation,
                endpoint=_endpoint_path(url),
                http_status=status_code,
                safe_response_body=redact_response_body(body),
            )
        return data

    def sync_record(self, record: dict[str, Any]) -> tuple[bool, str | None]:
        """Mengirim antrean lokal (telemetry Option A atau diagnosis lokal fallback) secara idempotent."""
        raw_payload = dict(record["payload"])
        is_telemetry_scan = (
            raw_payload.get("record_type") == "telemetry_scan"
            or (
                isinstance(raw_payload.get("telemetry"), dict)
                and raw_payload.get("schema_version") == "1.0"
                and "matched_rules" not in raw_payload
            )
        )

        if is_telemetry_scan:
            creds = self.get_paired_credentials()
            if not creds:
                err = "Perangkat belum terdaftar ke cloud FixIt."
                self.store.mark_failed(record["diagnosis_id"], err)
                return False, err
            try:
                res = self.submit_telemetry(
                    raw_payload["telemetry"],
                    scan_session_id=raw_payload.get("scan_session_id") or raw_payload.get("job_id"),
                    user_symptoms=raw_payload.get("user_symptoms"),
                    category_id=raw_payload.get("category_id"),
                    idempotency_key=str(record["idempotency_key"]),
                    diagnosis_id=str(record["diagnosis_id"]),
                    consent_granted=bool(raw_payload.get("consent_granted", True)),
                )
                self.store.mark_synced(
                    record["diagnosis_id"],
                    server_synced_at=res.get("synced_at"),
                )
                return True, None
            except Exception as exc:
                err_msg = format_cloud_exception(exc)
                _logger.warning("Sinkronisasi telemetry tertunda gagal: %s", err_msg)
                self.store.mark_failed(record["diagnosis_id"], err_msg)
                return False, err_msg

        operation = "sync_diagnosis_result"
        creds = self.get_paired_credentials()
        if not creds:
            err = "Perangkat belum terdaftar ke cloud FixIt."
            self.store.mark_failed(record["diagnosis_id"], err)
            return False, err

        try:
            edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        except ValueError as exc:
            msg = redact_secrets(str(exc))
            self.store.mark_failed(record["diagnosis_id"], msg)
            return False, msg

        payload = raw_payload
        payload["device_id"] = creds["device_id"]
        payload["consent_granted"] = True

        try:
            headers = self._device_headers(
                creds,
                idempotency_key=str(record["idempotency_key"]),
                operation=operation,
                require_publishable_key=True,
            )
        except CloudConfigurationError as exc:
            msg = format_cloud_exception(exc)
            self.store.mark_failed(record["diagnosis_id"], msg)
            return False, msg

        url = f"{edge_base}/agent-submit-result"
        try:
            status_code, body, resp_headers = self._request_with_meta(
                url,
                "POST",
                headers,
                payload,
                operation=operation,
            )
        except Exception as exc:
            err_msg = format_cloud_exception(exc)
            _logger.warning("Sinkronisasi hasil diagnosis gagal: %s", err_msg)
            self.store.mark_failed(record["diagnosis_id"], err_msg)
            return False, err_msg

        if status_code in {200, 201}:
            server_synced_at = body.get("synced_at") if isinstance(body, dict) else None
            self.store.mark_synced(record["diagnosis_id"], server_synced_at=server_synced_at)
            return True, None

        err_obj = _classify_http_error(
            operation=operation,
            endpoint=_endpoint_path(url),
            status_code=status_code,
            resp_body=body,
            resp_headers=resp_headers,
        )
        err_msg = format_cloud_exception(err_obj)
        _logger.warning("Server menolak hasil diagnosis: %s", err_msg)
        self.store.mark_failed(record["diagnosis_id"], err_msg)
        return False, err_msg

    def flush_pending(self, limit: int = 10, force_retry_failed: bool = False) -> dict[str, Any]:
        """Mengirim antrean diagnosis tertunda ke Supabase Edge Function `agent-submit-result`."""
        if not self.is_cloud_paired():
            return {
                "attempted": 0,
                "synced": 0,
                "failed": 0,
                "cloud_paired": False,
                "summary": self.store.get_sync_summary(),
            }

        claimed = self.store.claim_due_for_sync(
            limit=limit,
            force_retry_failed=force_retry_failed,
        )
        synced_count = 0
        failed_count = 0
        last_error: str | None = None

        for record in claimed:
            ok, err = self.sync_record(record)
            if ok:
                synced_count += 1
            else:
                failed_count += 1
                last_error = err

        return {
            "attempted": len(claimed),
            "synced": synced_count,
            "failed": failed_count,
            "last_error": last_error,
            "cloud_paired": True,
            "summary": self.store.get_sync_summary(),
        }
