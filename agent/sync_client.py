"""Klien Cloud HTTPS untuk FixIt Diagnostic Agent (Supabase Edge Functions).

Berkomunikasi eksklusif melalui koneksi HTTPS keluar (outbound) menggunakan `httpx`
(dengan connection pooling, verifikasi TLS ketat, dan timeout eksplisit) tanpa pernah
membuka server HTTP lokal atau port mendengarkan pada komputer pengguna.
"""

from __future__ import annotations

import json
import logging
import os
import re
import ssl
from typing import Any, Callable
import urllib.error
from urllib.parse import urlparse
import urllib.request

from agent.config import DEFAULT_WEB_DASHBOARD_URL, resolve_cloud_config
from agent.credentials import AgentCredentialStore
from agent.local_store import LocalDiagnosisStore
from agent.version import AGENT_VERSION

try:
    import httpx  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - fallback stdlib saat httpx tidak terpasang
    httpx = None  # type: ignore[assignment]

DEFAULT_CLOUD_API_URL = resolve_cloud_config()["supabase_url"]

_SECRET_PATTERN = re.compile(
    r"(fxt_dev_[A-Za-z0-9_-]+|fxt_claim_[A-Za-z0-9_-]+|fxt_guest_[A-Za-z0-9_-]+|Bearer\s+[A-Za-z0-9._-]+)"
)
_logger = logging.getLogger("fixit.agent.sync")

TransportFn = Callable[
    [str, str, dict[str, str], dict[str, Any] | None, float],
    tuple[int, dict[str, Any]],
]


class DeviceConflictError(RuntimeError):
    """Dilempar ketika device_uuid sudah terdaftar aktif dan ditolak untuk registrasi ulang (409)."""


def redact_secrets(text: str) -> str:
    """Menyensor token perangkat, claim token, guest token, atau header Bearer agar tidak pernah masuk log."""
    return _SECRET_PATTERN.sub("[REDACTED]", str(text or ""))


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


def compute_poll_backoff(consecutive_errors: int, base_interval_seconds: float = 2.5) -> float:
    """Menghitung jeda polling eksponensial yang ramah jaringan saat koneksi cloud terganggu."""
    if consecutive_errors <= 0:
        return max(2.0, min(base_interval_seconds, 10.0))
    exponent = min(4, consecutive_errors - 1)
    return min(30.0, max(2.5, base_interval_seconds) * (2**exponent))


def _optional_publishable_headers() -> dict[str, str]:
    """Menambahkan header public `apikey` opsional bila dikonfigurasi (bukan service_role key)."""
    key = resolve_cloud_config().get("supabase_publishable_key", "").strip()
    if not key:
        return {}
    return {"apikey": key}


def _stdlib_https_transport(
    url: str,
    method: str,
    headers: dict[str, str],
    body: dict[str, Any] | None,
    timeout: float,
) -> tuple[int, dict[str, Any]]:
    if not url.startswith("https://"):
        raise ValueError("Hanya koneksi HTTPS yang diizinkan.")
    encoded = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url=url, data=encoded, headers=headers, method=method)
    context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=context) as resp:
            raw_text = resp.read().decode("utf-8")
            parsed = json.loads(raw_text) if raw_text.strip() else {}
            return int(resp.status), parsed if isinstance(parsed, dict) else {"data": parsed}
    except urllib.error.HTTPError as exc:
        raw_err = exc.read().decode("utf-8", errors="replace")
        try:
            parsed_err = json.loads(raw_err)
        except json.JSONDecodeError:
            parsed_err = {"detail": raw_err or f"HTTP {exc.code}"}
        return int(exc.code), parsed_err if isinstance(parsed_err, dict) else {"detail": str(parsed_err)}


class CloudSyncClient:
    """Klien HTTPS persisten untuk pairing, heartbeat, job polling, dan pengiriman hasil ke Supabase."""

    def __init__(
        self,
        store: LocalDiagnosisStore | None = None,
        credential_store: AgentCredentialStore | None = None,
        transport: TransportFn | None = None,
        timeout_seconds: float = 12.0,
    ) -> None:
        self.store = store or LocalDiagnosisStore()
        self.credential_store = credential_store or AgentCredentialStore()
        self._custom_transport = transport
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

    def _request(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: dict[str, Any] | None,
        timeout: float | None = None,
    ) -> tuple[int, dict[str, Any]]:
        effective_timeout = timeout or self.timeout_seconds
        if self._custom_transport is not None:
            return self._custom_transport(url, method, headers, body, effective_timeout)

        if not url.startswith("https://"):
            raise ValueError("Koneksi cloud non-HTTPS ditolak oleh Agent.")

        if self._httpx_client is not None:
            resp = self._httpx_client.request(
                method=method,
                url=url,
                headers=headers,
                json=body,
                timeout=effective_timeout,
            )
            try:
                parsed = resp.json() if resp.content else {}
            except ValueError:
                parsed = {"detail": resp.text or f"HTTP {resp.status_code}"}
            return int(resp.status_code), parsed if isinstance(parsed, dict) else {"data": parsed}

        return _stdlib_https_transport(url, method, headers, body, effective_timeout)

    def get_paired_credentials(self) -> dict[str, Any] | None:
        return self.credential_store.load()

    def is_cloud_paired(self) -> bool:
        return self.get_paired_credentials() is not None

    def _device_headers(self, creds: dict[str, Any], idempotency_key: str | None = None) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {creds['device_token']}",
            **_optional_publishable_headers(),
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
            **_optional_publishable_headers(),
        }

        status_code, resp_body = self._request(
            f"{edge_base}/agent-pair",
            "POST",
            headers,
            payload,
        )
        if status_code not in {200, 201}:
            detail = redact_secrets(
                str(
                    resp_body.get("detail")
                    or resp_body.get("message")
                    or f"Pairing cloud gagal (HTTP {status_code})."
                )
            )
            raise RuntimeError(detail)

        device_id = str(resp_body.get("device_id") or "")
        device_token = str(resp_body.get("device_token") or "")
        if not device_id or not device_token:
            raise RuntimeError("Respons pairing cloud tidak menyertakan kredensial perangkat.")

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
            **_optional_publishable_headers(),
        }

        status_code, resp_body = self._request(
            f"{edge_base}/agent-register-anonymous-device",
            "POST",
            headers,
            payload,
        )
        if status_code == 409:
            detail = redact_secrets(
                str(resp_body.get("detail") or "Perangkat dengan UUID ini sudah terdaftar aktif.")
            )
            raise DeviceConflictError(detail)

        if status_code not in {200, 201}:
            detail = redact_secrets(
                str(
                    resp_body.get("detail")
                    or resp_body.get("message")
                    or f"Registrasi otomatis gagal (HTTP {status_code})."
                )
            )
            raise RuntimeError(detail)

        device_id = str(resp_body.get("device_id") or "")
        device_token = str(resp_body.get("device_token") or "")
        if not device_id or not device_token:
            raise RuntimeError("Respons registrasi perangkat tidak menyertakan kredensial perangkat.")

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

    def create_claim_token(self) -> dict[str, Any]:
        """Meminta token klaim browser sekali pakai (5 menit) via `agent-create-claim-token`."""
        creds = self.get_paired_credentials()
        if not creds:
            raise RuntimeError("Perangkat belum terdaftar ke cloud.")
        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        status_code, body = self._request(
            f"{edge_base}/agent-create-claim-token",
            "POST",
            self._device_headers(creds),
            {},
        )
        if status_code != 200 or not body.get("claim_token"):
            detail = redact_secrets(str(body.get("detail") or f"Gagal membuat token klaim (HTTP {status_code})."))
            raise RuntimeError(detail)
        return {
            "device_id": str(body.get("device_id") or creds["device_id"]),
            "claim_token": str(body["claim_token"]),
            "expires_at": body.get("expires_at"),
            "expires_in_seconds": int(body.get("expires_in_seconds") or 300),
            "claim_status": str(body.get("claim_status") or creds.get("claim_status") or "unclaimed"),
        }

    def rotate_credential(self) -> dict[str, Any]:
        """Merotasi device_token secara aman via `agent-rotate-credential` dan memperbarui penyimpanan lokal."""
        creds = self.get_paired_credentials()
        if not creds:
            raise RuntimeError("Perangkat belum memiliki kredensial aktif.")
        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        status_code, body = self._request(
            f"{edge_base}/agent-rotate-credential",
            "POST",
            self._device_headers(creds),
            {},
        )
        if status_code != 200 or not body.get("device_token"):
            detail = redact_secrets(str(body.get("detail") or f"Rotasi kredensial gagal (HTTP {status_code})."))
            raise RuntimeError(detail)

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
        creds = self.get_paired_credentials()
        if not creds:
            return {"ok": False, "revoked": True, "detail": "Perangkat belum dipairing."}

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        info = device_info or {}
        payload: dict[str, Any] = {
            "agent_version": AGENT_VERSION,
            "os_version": info.get("os_version", ""),
            "processor_name": info.get("processor_name") or "",
        }
        if telemetry_snapshot is not None:
            payload["telemetry_snapshot"] = telemetry_snapshot

        try:
            status_code, body = self._request(
                f"{edge_base}/agent-heartbeat",
                "POST",
                self._device_headers(creds),
                payload,
            )
        except Exception as exc:
            return {
                "ok": False,
                "revoked": False,
                "detail": redact_secrets(f"Koneksi cloud gagal: {type(exc).__name__}"),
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
        if status_code in {401, 403}:
            return {"ok": False, "revoked": True, "detail": redact_secrets(str(body.get("detail") or "Kredensial dicabut."))}
        return {"ok": False, "revoked": False, "detail": redact_secrets(str(body.get("detail") or f"HTTP {status_code}"))}

    def poll_next_job(self) -> dict[str, Any]:
        """Mengambil dan mengklaim secara atomik satu diagnosis job 'pending' via `agent-poll-jobs`."""
        creds = self.get_paired_credentials()
        if not creds:
            return {"ok": False, "job": None, "revoked": True, "detail": "Perangkat belum dipairing."}

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        try:
            status_code, body = self._request(
                f"{edge_base}/agent-poll-jobs",
                "POST",
                self._device_headers(creds),
                {},
            )
        except Exception as exc:
            return {
                "ok": False,
                "job": None,
                "revoked": False,
                "detail": redact_secrets(f"Koneksi cloud gagal: {type(exc).__name__}"),
            }
        if status_code == 200:
            return {
                "ok": True,
                "revoked": False,
                "job": body.get("job"),
                "poll_interval_seconds": float(body.get("poll_interval_seconds") or 2.5),
            }
        if status_code in {401, 403}:
            return {"ok": False, "job": None, "revoked": True, "detail": redact_secrets(str(body.get("detail") or "Kredensial dicabut."))}
        return {"ok": False, "job": None, "revoked": False, "detail": redact_secrets(str(body.get("detail") or f"HTTP {status_code}"))}

    def update_job_status(
        self,
        job_id: str,
        status: str,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> bool:
        """Melaporkan transisi status job (`running` / `failed`) via `agent-update-job`."""
        creds = self.get_paired_credentials()
        if not creds:
            return False

        edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        payload: dict[str, Any] = {"job_id": job_id, "status": status}
        if error_code:
            payload["error_code"] = error_code
        if error_message:
            payload["error_message"] = redact_secrets(error_message)[:500]

        try:
            status_code, _ = self._request(
                f"{edge_base}/agent-update-job",
                "POST",
                self._device_headers(creds),
                payload,
            )
            return status_code == 200
        except Exception:
            return False

    def disconnect_cloud(self, revoke: bool = False) -> dict[str, Any]:
        """Mengirim sinyal putus ke `agent-disconnect`.

        - `revoke=False` (default pada Ctrl+C): menandai perangkat `Offline` tanpa mencabut token.
        - `revoke=True` (--disconnect-cloud): mencabut kredensial permanen di cloud dan menghapus kredensial lokal.
        """
        creds = self.get_paired_credentials()
        if not creds:
            return {"disconnected": True, "revoked": revoke, "remote_acknowledged": False}

        remote_ack = False
        try:
            edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
            status_code, _ = self._request(
                f"{edge_base}/agent-disconnect",
                "POST",
                self._device_headers(creds),
                {"device_id": creds["device_id"], "revoke": revoke},
                timeout=6.0,
            )
            remote_ack = status_code in {200, 204}
        except Exception:
            remote_ack = False

        if revoke:
            self.credential_store.clear()

        return {
            "disconnected": True,
            "revoked": revoke,
            "remote_acknowledged": remote_ack,
        }

    def sync_record(self, record: dict[str, Any]) -> tuple[bool, str | None]:
        """Mengirim satu hasil diagnosis lokal ke `agent-submit-result` secara idempotent."""
        creds = self.get_paired_credentials()
        if not creds:
            err = "Perangkat belum dipairing ke akun cloud FixIt."
            self.store.mark_failed(record["diagnosis_id"], err)
            return False, err

        try:
            edge_base = normalize_edge_functions_base_url(creds["cloud_api_url"])
        except ValueError as exc:
            msg = redact_secrets(str(exc))
            self.store.mark_failed(record["diagnosis_id"], msg)
            return False, msg

        payload = dict(record["payload"])
        payload["device_id"] = creds["device_id"]
        payload["consent_granted"] = True

        headers = self._device_headers(creds, idempotency_key=str(record["idempotency_key"]))

        try:
            status_code, body = self._request(
                f"{edge_base}/agent-submit-result",
                "POST",
                headers,
                payload,
            )
        except Exception as exc:
            err_msg = f"Koneksi cloud gagal: {type(exc).__name__}"
            self.store.mark_failed(record["diagnosis_id"], err_msg)
            return False, err_msg

        if status_code in {200, 201}:
            server_synced_at = body.get("synced_at") if isinstance(body, dict) else None
            self.store.mark_synced(record["diagnosis_id"], server_synced_at=server_synced_at)
            return True, None

        if status_code in {401, 403}:
            err_msg = redact_secrets(
                str(
                    body.get("detail")
                    or "Kredensial perangkat ditolak atau telah dicabut. Lakukan pairing ulang."
                )
            )
        else:
            err_msg = redact_secrets(
                str(
                    body.get("detail")
                    or body.get("message")
                    or f"Server cloud mengembalikan HTTP {status_code}."
                )
            )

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
