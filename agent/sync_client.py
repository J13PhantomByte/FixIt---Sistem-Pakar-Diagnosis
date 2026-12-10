"""Klien Sinkronisasi Cloud HTTPS untuk FixIt Diagnostic Agent.

Mengirim hasil diagnosis yang sudah dijalankan secara lokal ke Backend Cloud FixIt
menggunakan HTTPS + Bearer device token + X-Idempotency-Key.
Tidak bergantung pada CORS browser maupun koneksi localhost dari website.
"""

from __future__ import annotations

import json
import logging
import ssl
import threading
from typing import Any, Callable
import urllib.error
from urllib.parse import urlparse
import urllib.request

from agent.credentials import AgentCredentialStore
from agent.local_store import LocalDiagnosisStore
from agent.version import AGENT_VERSION

DEFAULT_CLOUD_API_URL = "https://fixit-ten-orcin.vercel.app"
_logger = logging.getLogger("fixit.agent.sync")


def validate_cloud_base_url(raw_url: str) -> str:
    """Memastikan URL backend cloud menggunakan HTTPS (atau loopback lokal untuk dev/test)."""
    cleaned = raw_url.strip().rstrip("/")
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    is_loopback = host in {"127.0.0.1", "localhost", "::1"}
    if parsed.scheme == "https" and host:
        return cleaned
    if parsed.scheme == "http" and is_loopback:
        return cleaned
    raise ValueError(
        "URL backend cloud harus menggunakan HTTPS (HTTP hanya diizinkan untuk localhost/127.0.0.1 saat pengembangan)."
    )


def _default_http_transport(
    url: str,
    method: str,
    headers: dict[str, str],
    body: dict[str, Any] | None,
    timeout: float,
) -> tuple[int, dict[str, Any]]:
    encoded = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url=url, data=encoded, headers=headers, method=method)
    context = ssl.create_default_context() if url.startswith("https://") else None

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


TransportFn = Callable[[str, str, dict[str, str], dict[str, Any] | None, float], tuple[int, dict[str, Any]]]


class CloudSyncClient:
    """Mengelola pairing device ke akun cloud serta upload idempotent diagnosis lokal."""

    def __init__(
        self,
        store: LocalDiagnosisStore | None = None,
        credential_store: AgentCredentialStore | None = None,
        transport: TransportFn | None = None,
        timeout_seconds: float = 12.0,
    ) -> None:
        self.store = store or LocalDiagnosisStore()
        self.credential_store = credential_store or AgentCredentialStore()
        self._transport = transport or _default_http_transport
        self.timeout_seconds = timeout_seconds

    def get_paired_credentials(self) -> dict[str, Any] | None:
        return self.credential_store.load()

    def is_cloud_paired(self) -> bool:
        return self.get_paired_credentials() is not None

    def pair_device(
        self,
        pairing_code: str,
        device_info: dict[str, Any],
        cloud_api_url: str = DEFAULT_CLOUD_API_URL,
        device_name: str | None = None,
    ) -> dict[str, Any]:
        """Menukarkan kode pairing dari website menjadi device_id + device_token cloud."""
        clean_url = validate_cloud_base_url(cloud_api_url)
        clean_code = pairing_code.strip().upper()
        if not clean_code:
            raise ValueError("Kode pairing tidak boleh kosong.")

        payload = {
            "pairing_code": clean_code,
            "device_name": device_name or device_info.get("hostname") or "FixIt Windows PC",
            "os_family": device_info.get("os_family", "windows"),
            "os_name": device_info.get("os_name", "Windows"),
            "os_version": device_info.get("os_version", ""),
            "architecture": device_info.get("architecture", "AMD64"),
            "hostname": device_info.get("hostname", "unknown-host"),
            "agent_version": AGENT_VERSION,
        }

        status_code, resp_body = self._transport(
            f"{clean_url}/api/v1/auth/device/pair",
            "POST",
            {"Content-Type": "application/json", "Accept": "application/json"},
            payload,
            self.timeout_seconds,
        )
        if status_code not in {200, 201}:
            detail = str(resp_body.get("detail") or f"Pairing cloud gagal (HTTP {status_code}).")
            raise RuntimeError(detail)

        device_id = str(resp_body.get("device_id") or "")
        device_token = str(resp_body.get("device_token") or "")
        if not device_id or not device_token:
            raise RuntimeError("Respons pairing cloud tidak menyertakan kredensial perangkat.")

        backend_used = self.credential_store.save(
            {
                "device_id": device_id,
                "device_token": device_token,
                "cloud_api_url": clean_url,
                "device_name": resp_body.get("device_name") or payload["device_name"],
                "user_email": resp_body.get("user_email") or "",
                "paired_at": resp_body.get("paired_at") or "",
            }
        )
        return {
            "paired": True,
            "device_id": device_id,
            "device_name": resp_body.get("device_name") or payload["device_name"],
            "cloud_api_url": clean_url,
            "credential_backend": backend_used,
            "user_email": resp_body.get("user_email"),
        }

    def disconnect_cloud(self) -> dict[str, Any]:
        """Memutus perangkat dari cloud dan menghapus kredensial tersimpan."""
        creds = self.get_paired_credentials()
        if not creds:
            return {"disconnected": True, "remote_revoked": False}

        remote_revoked = False
        try:
            url = validate_cloud_base_url(creds["cloud_api_url"])
            status_code, _ = self._transport(
                f"{url}/api/v1/devices/disconnect",
                "POST",
                {
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {creds['device_token']}",
                },
                {"device_id": creds["device_id"]},
                self.timeout_seconds,
            )
            remote_revoked = status_code in {200, 204}
        except Exception:
            remote_revoked = False

        self.credential_store.clear()
        return {"disconnected": True, "remote_revoked": remote_revoked}

    def sync_record(self, record: dict[str, Any]) -> tuple[bool, str | None]:
        """Mengirim satu diagnosis lokal ke cloud secara idempotent."""
        creds = self.get_paired_credentials()
        if not creds:
            err = "Perangkat belum dipairing ke akun cloud FixIt."
            self.store.mark_failed(record["diagnosis_id"], err)
            return False, err

        try:
            base_url = validate_cloud_base_url(creds["cloud_api_url"])
        except ValueError as exc:
            self.store.mark_failed(record["diagnosis_id"], str(exc))
            return False, str(exc)

        payload = dict(record["payload"])
        payload["device_id"] = creds["device_id"]
        payload["consent_granted"] = True

        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {creds['device_token']}",
            "X-Idempotency-Key": str(record["idempotency_key"]),
        }

        try:
            status_code, body = self._transport(
                f"{base_url}/api/v1/diagnoses",
                "POST",
                headers,
                payload,
                self.timeout_seconds,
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
            err_msg = str(
                body.get("detail")
                or "Token perangkat ditolak atau telah dicabut. Lakukan pairing ulang."
            )
        else:
            err_msg = str(body.get("detail") or f"Server cloud mengembalikan HTTP {status_code}.")

        self.store.mark_failed(record["diagnosis_id"], err_msg)
        return False, err_msg

    def flush_pending(self, limit: int = 10, force_retry_failed: bool = False) -> dict[str, Any]:
        """Mengirim antrean diagnosis tertunda ke cloud backend."""
        if not self.is_cloud_paired():
            summary = self.store.get_sync_summary()
            return {
                "attempted": 0,
                "synced": 0,
                "failed": 0,
                "cloud_paired": False,
                "summary": summary,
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


class BackgroundSyncWorker:
    """Worker latar belakang untuk retry otomatis diagnosis tertunda saat koneksi pulih."""

    def __init__(
        self,
        sync_client: CloudSyncClient,
        poll_interval_seconds: float = 5.0,
    ) -> None:
        self.sync_client = sync_client
        self.poll_interval_seconds = max(1.0, poll_interval_seconds)
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_loop, name="FixItCloudSync", daemon=True)
        self._thread.start()

    def trigger_now(self) -> None:
        self._wake_event.set()

    def stop(self, timeout: float = 2.0) -> None:
        self._stop_event.set()
        self._wake_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=timeout)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.sync_client.flush_pending(limit=10, force_retry_failed=False)
            except Exception as exc:
                _logger.warning("Iterasi sinkronisasi latar belakang gagal: %s", type(exc).__name__)
            self._wake_event.wait(timeout=self.poll_interval_seconds)
            self._wake_event.clear()
