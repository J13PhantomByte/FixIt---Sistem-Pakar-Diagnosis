"""Pengujian end-to-end Diagnosis Lokal + Antrean SQLite + 8 Edge Functions Cloud Workflow."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import secrets
import tempfile
import unittest
import uuid

from agent.credentials import AgentCredentialStore
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis
from agent.fact_processor import build_local_facts
from agent.local_store import LocalDiagnosisStore, compute_backoff_seconds
from agent.sync_client import CloudSyncClient
from agent.version import AGENT_VERSION
from backend.app.knowledge_base.data import KNOWLEDGE_BASE_VERSION


def _sample_high_temp_ram_telemetry() -> dict[str, object]:
    return {
        "collected_at": "2026-12-10T08:00:00+00:00",
        "agent_version": AGENT_VERSION,
        "cpu": {
            "processor_name": "Intel Core i7-12700H",
            "utilization_percent": 91.2,
            "physical_cores": 14,
            "logical_cores": 20,
            "frequency_mhz": 1100.0,
            "temperature_celsius": 93.5,
            "status": "critical",
            "temperature_status": "critical",
        },
        "ram": {
            "total_gb": 16.0,
            "used_gb": 14.8,
            "available_gb": 1.2,
            "utilization_percent": 92.5,
            "status": "critical",
        },
        "storage": {
            "disk_model": "NVMe SSD",
            "mount_point": "C:\\",
            "total_gb": 512.0,
            "used_gb": 300.0,
            "available_gb": 212.0,
            "utilization_percent": 58.6,
            "status": "normal",
        },
        "gpu": {
            "name": None,
            "utilization_percent": None,
            "temperature_celsius": None,
            "dedicated_memory_gb": None,
            "status": "unsupported",
        },
        "battery": {
            "present": False,
            "percent": None,
            "charging": None,
            "health_percent": None,
            "status": "unsupported",
            "health_status": "unsupported",
        },
        "network": {
            "connected": True,
            "active_adapter": "Wi-Fi",
            "upload_kbps": 12.0,
            "download_kbps": 150.0,
            "status": "normal",
        },
        "system": {
            "os_family": "windows",
            "os_name": "Windows 11 Pro",
            "os_version": "10.0.22631",
            "hostname": "FIXIT-LAB-PC",
            "architecture": "AMD64",
            "uptime_seconds": 3600,
        },
    }


class MockSupabaseEdgeRouter:
    """Mensimulasikan 8 Supabase Edge Functions + RLS + FOR UPDATE SKIP LOCKED untuk pengujian E2E lokal."""

    def __init__(self) -> None:
        self.users: dict[str, str] = {"user-a-token": "user-a", "user-b-token": "user-b"}
        self.pairings: dict[str, dict[str, object]] = {}
        self.devices: dict[str, dict[str, object]] = {}
        self.device_credentials: dict[str, dict[str, object]] = {}
        self.jobs: dict[str, dict[str, object]] = {}
        self.diagnoses: dict[str, dict[str, object]] = {}
        self.idempotency_index: dict[tuple[str, str], str] = {}

    @staticmethod
    def _hash_secret(raw: str) -> str:
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def create_pairing_code(self, user_jwt: str, device_label: str) -> tuple[int, dict[str, object]]:
        user_id = self.users.get(user_jwt)
        if not user_id:
            return 401, {"detail": "Unauthorized"}
        code = "AB12CD34" if "AB12CD34" not in self.pairings else secrets.token_hex(4).upper()
        self.pairings[self._hash_secret(code)] = {
            "user_id": user_id,
            "device_label": device_label,
            "used": False,
        }
        return 200, {"pairing_code": code, "expires_in_seconds": 600}

    def create_diagnosis_job(
        self,
        user_jwt: str,
        device_id: str,
        category_id: str | None = None,
        requested_symptoms: list[str] | None = None,
    ) -> tuple[int, dict[str, object]]:
        user_id = self.users.get(user_jwt)
        if not user_id:
            return 401, {"detail": "Unauthorized"}
        device = self.devices.get(device_id)
        if not device or device["user_id"] != user_id or device["device_status"] == "revoked":
            return 403, {"detail": "RLS: perangkat bukan milik akun atau sudah dicabut."}
        job_id = str(uuid.uuid4())
        self.jobs[job_id] = {
            "id": job_id,
            "user_id": user_id,
            "device_id": device_id,
            "category_id": category_id,
            "requested_symptoms": requested_symptoms or [],
            "status": "pending",
            "result_id": None,
            "error_code": None,
            "error_message": None,
        }
        return 201, dict(self.jobs[job_id])

    def _authenticate_device(self, auth_header: str | None) -> dict[str, object] | None:
        if not auth_header or not auth_header.startswith("Bearer "):
            return None
        token = auth_header[7:].strip()
        token_hash = self._hash_secret(token)
        cred = self.device_credentials.get(token_hash)
        if not cred or cred.get("revoked_at") is not None:
            return None
        device = self.devices.get(str(cred["device_id"]))
        if not device or device["device_status"] == "revoked":
            return None
        return device

    def handle_http(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: dict[str, object] | None,
    ) -> tuple[int, dict[str, object]]:
        auth_header = headers.get("Authorization")
        user_id = (
            self.users.get(auth_header[7:].strip())
            if auth_header and auth_header.startswith("Bearer ")
            else None
        )

        if url.endswith("/functions/v1/create-device-pairing") and method == "POST":
            if not user_id:
                return 401, {"detail": "Unauthorized"}
            return self.create_pairing_code(auth_header[7:].strip(), str((body or {}).get("device_label") or ""))

        if url.endswith("/functions/v1/agent-pair") and method == "POST":
            raw_code = str((body or {}).get("pairing_code") or "").strip().upper()
            code_hash = self._hash_secret(raw_code)
            row = self.pairings.get(code_hash)
            if not row or row["used"]:
                return 401, {"detail": "Kode pairing tidak valid atau sudah digunakan."}
            row["used"] = True
            device_id = str(uuid.uuid4())
            device_token = f"fxt_dev_{secrets.token_urlsafe(24)}"
            token_hash = self._hash_secret(device_token)
            self.devices[device_id] = {
                "id": device_id,
                "user_id": row["user_id"],
                "device_name": (body or {}).get("device_name") or row["device_label"] or "FixIt Windows PC",
                "operating_system": (body or {}).get("operating_system") or "Windows",
                "os_family": (body or {}).get("os_family") or "windows",
                "hostname": (body or {}).get("hostname") or "FIXIT-PC",
                "processor_name": (body or {}).get("processor_name") or "",
                "agent_version": (body or {}).get("agent_version") or AGENT_VERSION,
                "device_status": "active",
                "is_online": True,
            }
            self.device_credentials[token_hash] = {
                "device_id": device_id,
                "revoked_at": None,
            }
            return 200, {
                "device_id": device_id,
                "device_token": device_token,
                "device_name": self.devices[device_id]["device_name"],
                "paired_at": "2026-12-10T08:01:00+00:00",
                "poll_interval_seconds": 2.5,
                "heartbeat_interval_seconds": 20.0,
            }

        if url.endswith("/functions/v1/agent-heartbeat") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
            device["is_online"] = True
            device["device_status"] = "active"
            if (body or {}).get("agent_version"):
                device["agent_version"] = str((body or {})["agent_version"])
            return 200, {
                "ok": True,
                "device_id": device["id"],
                "poll_interval_seconds": 2.5,
                "heartbeat_interval_seconds": 20.0,
            }

        if url.endswith("/functions/v1/agent-poll-jobs") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
            device["is_online"] = True
            device["device_status"] = "active"
            for job in self.jobs.values():
                if job["device_id"] == device["id"] and job["status"] == "pending":
                    job["status"] = "claimed"
                    return 200, {"job": dict(job), "poll_interval_seconds": 2.5}
            return 200, {"job": None, "poll_interval_seconds": 2.5}

        if url.endswith("/functions/v1/agent-update-job") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid."}
            payload = body or {}
            job = self.jobs.get(str(payload.get("job_id") or ""))
            if not job or job["device_id"] != device["id"]:
                return 404, {"detail": "Job tidak ditemukan."}
            next_status = str(payload.get("status") or "")
            if next_status not in {"running", "failed"}:
                return 400, {"detail": "Transisi status tidak valid."}
            job["status"] = next_status
            if next_status == "failed":
                job["error_code"] = payload.get("error_code")
                job["error_message"] = payload.get("error_message")
            return 200, {"updated": True, "job": dict(job)}

        if url.endswith("/functions/v1/agent-submit-result") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
            payload = body or {}
            if payload.get("consent_granted") is not True:
                return 400, {"detail": "Persetujuan wajib diberikan."}
            diag_id = str(payload.get("diagnosis_id") or "")
            idem = headers.get("X-Idempotency-Key") or diag_id
            key = (str(device["id"]), idem)
            if key in self.idempotency_index:
                existing_id = self.idempotency_index[key]
                return 200, {
                    "synced": True,
                    "id": existing_id,
                    "diagnosis_id": existing_id,
                    "device_id": device["id"],
                    "job_id": payload.get("job_id"),
                    "synced_at": "2026-12-10T08:02:00+00:00",
                    "duplicate": True,
                }
            job_id = payload.get("job_id")
            if isinstance(job_id, str) and job_id in self.jobs:
                job = self.jobs[job_id]
                if job["device_id"] != device["id"]:
                    return 403, {"detail": "Job bukan milik perangkat ini."}
                job["status"] = "completed"
                job["result_id"] = diag_id

            self.idempotency_index[key] = diag_id
            self.diagnoses[diag_id] = {
                "id": diag_id,
                "user_id": device["user_id"],
                "device_id": device["id"],
                "job_id": job_id,
                "knowledge_base_version": payload.get("knowledge_base_version"),
                "matched_rules": payload.get("matched_rules", []),
            }
            return 201, {
                "synced": True,
                "id": diag_id,
                "diagnosis_id": diag_id,
                "device_id": device["id"],
                "job_id": job_id,
                "synced_at": "2026-12-10T08:02:00+00:00",
                "duplicate": False,
            }

        if url.endswith("/functions/v1/cancel-diagnosis-job") and method == "POST":
            if not user_id:
                return 401, {"detail": "Unauthorized"}
            job_id = str((body or {}).get("job_id") or "")
            job = self.jobs.get(job_id)
            if not job or job["user_id"] != user_id:
                return 404, {"detail": "Job diagnosis tidak ditemukan."}
            if job["status"] not in {"pending", "claimed"}:
                return 409, {"detail": "Job sudah selesai atau dibatalkan."}
            job["status"] = "cancelled"
            return 200, {"cancelled": True, "job": {"id": job_id, "status": "cancelled"}}

        if url.endswith("/functions/v1/agent-disconnect") and method == "POST":
            device = self._authenticate_device(auth_header)
            target_id = str((body or {}).get("device_id") or (device["id"] if device else ""))
            target = self.devices.get(target_id)
            if not target:
                return 404, {"detail": "Perangkat tidak ditemukan."}
            if device and device["id"] != target["id"]:
                return 403, {"detail": "Forbidden"}
            if not device and target["user_id"] != user_id:
                return 404, {"detail": "Perangkat tidak dimiliki akun ini."}

            should_revoke = True if not device else bool((body or {}).get("revoke", False))
            target["is_online"] = False
            if should_revoke:
                target["device_status"] = "revoked"
                for cred in self.device_credentials.values():
                    if cred["device_id"] == target_id:
                        cred["revoked_at"] = "2026-12-10T08:15:00+00:00"
            else:
                target["device_status"] = "offline"
            return 200, {"disconnected": True, "revoked": should_revoke, "device_id": target_id}

        return 404, {"detail": "Edge function not found"}


class TestLocalDiagnosisAndSupabaseSync(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._tmp_path = Path(self._tmpdir.name)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_01_fact_processor_preserves_missing_sensors(self) -> None:
        telemetry = _sample_high_temp_ram_telemetry()
        facts = build_local_facts(telemetry, user_symptom_ids=["G08", "INVALID_ID"])
        self.assertIn("T01", facts["fact_ids"])
        self.assertIn("G06", facts["fact_ids"])
        self.assertIn("G02", facts["fact_ids"])
        self.assertIn("G08", facts["fact_ids"])
        self.assertIn("INVALID_ID", facts["rejected_symptoms"])
        self.assertIn("Suhu GPU", facts["unsupported_sensors"])
        self.assertIn("Utilisasi GPU", facts["unsupported_sensors"])
        self.assertIn("Baterai (tidak terdeteksi / PC desktop)", facts["unsupported_sensors"])

    def test_02_local_forward_chaining_produces_versioned_diagnosis_with_job_id(self) -> None:
        telemetry = _sample_high_temp_ram_telemetry()
        diagnosis = run_local_diagnosis(
            telemetry=telemetry,
            user_symptom_ids=["G08", "G07"],
            job_id="job-xyz-1",
            consent_granted=True,
        )
        self.assertEqual(diagnosis["execution_mode"], "local_forward_chaining")
        self.assertEqual(diagnosis["agent_version"], AGENT_VERSION)
        self.assertEqual(diagnosis["knowledge_base_version"], KNOWLEDGE_BASE_VERSION)
        self.assertEqual(diagnosis["job_id"], "job-xyz-1")
        self.assertIn(diagnosis["status"], {"full_match", "partial_match"})
        self.assertGreater(len(diagnosis["matched_rules"]), 0)
        self.assertGreater(diagnosis["highest_match_pct"], 50.0)
        self.assertGreater(len(diagnosis["solutions"]), 0)
        self.assertGreater(len(diagnosis["inference_trace"]), 0)

    def test_03_local_sqlite_queue_exponential_backoff_and_no_auto_delete(self) -> None:
        store = LocalDiagnosisStore(self._tmp_path / "agent_sync.db")
        diag = run_local_diagnosis(_sample_high_temp_ram_telemetry(), user_symptom_ids=["G08"])
        saved = store.save_diagnosis(diag)
        self.assertEqual(saved["sync_status"], "pending")

        claimed = store.claim_due_for_sync(limit=5)
        self.assertEqual(len(claimed), 1)
        self.assertEqual(claimed[0]["sync_status"], "syncing")

        failed_1 = store.mark_failed(diag["diagnosis_id"], "Network unreachable")
        self.assertEqual(failed_1["retry_count"], 1)
        self.assertEqual(failed_1["backoff_seconds"], 5)
        self.assertEqual(compute_backoff_seconds(3), 20)
        self.assertEqual(compute_backoff_seconds(10), 300)

        summary = store.get_sync_summary()
        self.assertEqual(summary["unsynced_total"], 1)
        self.assertEqual(summary["failed"], 1)

        store.mark_synced(diag["diagnosis_id"], "2026-12-10T08:05:00+00:00")
        summary_after = store.get_sync_summary()
        self.assertEqual(summary_after["synced"], 1)
        self.assertEqual(summary_after["unsynced_total"], 0)

    def test_04_credential_store_saves_loads_and_clears_securely(self) -> None:
        sample_creds = {
            "device_id": "dev-123",
            "device_token": "fxt_dev_secret_token",
            "cloud_api_url": "https://demo.supabase.co/functions/v1/",
            "device_name": "Lab Windows PC",
        }
        cred_path = self._tmp_path / "creds" / "credentials.json"
        creds_store = AgentCredentialStore(storage_path=cred_path, use_windows_keyring=False)
        backend = creds_store.save(sample_creds)

        if os.name == "nt":
            self.assertEqual(backend, "windows_dpapi_file")
            raw_on_disk = cred_path.read_text(encoding="utf-8")
            self.assertNotIn("fxt_dev_secret_token", raw_on_disk)
            self.assertNotIn("dev-123", raw_on_disk)
            envelope = json.loads(raw_on_disk)
            self.assertEqual(envelope.get("format"), "windows_dpapi_v1")
            self.assertTrue(envelope.get("ciphertext_b64"))

            loaded = creds_store.load()
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded["device_id"], "dev-123")
            self.assertEqual(loaded["device_token"], "fxt_dev_secret_token")
            self.assertEqual(loaded["cloud_api_url"], "https://demo.supabase.co/functions/v1")

            creds_store.clear()
            self.assertIsNone(creds_store.load())
            self.assertFalse(cred_path.exists())

            # Pastikan Windows Credential Manager juga dapat menyimpan & menghapus tanpa meninggalkan file plaintext
            keyring_path = self._tmp_path / "creds" / "keyring_fallback.json"
            keyring_store = AgentCredentialStore(
                storage_path=keyring_path,
                target_name=f"FixItDiagnosticAgent/Test-{uuid.uuid4()}",
                use_windows_keyring=True,
            )
            try:
                kr_backend = keyring_store.save(sample_creds)
                self.assertIn(kr_backend, {"windows_credential_manager", "windows_dpapi_file"})
                if kr_backend == "windows_credential_manager":
                    self.assertFalse(keyring_path.exists())
                kr_loaded = keyring_store.load()
                self.assertIsNotNone(kr_loaded)
                assert kr_loaded is not None
                self.assertEqual(kr_loaded["device_id"], "dev-123")
                self.assertEqual(kr_loaded["device_token"], "fxt_dev_secret_token")
            finally:
                keyring_store.clear()
                self.assertIsNone(keyring_store.load())
        else:
            self.assertEqual(backend, "restricted_local_file")
            loaded = creds_store.load()
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded["device_id"], "dev-123")
            self.assertEqual(loaded["device_token"], "fxt_dev_secret_token")
            self.assertEqual(loaded["cloud_api_url"], "https://demo.supabase.co/functions/v1")
            dir_mode = cred_path.parent.stat().st_mode & 0o777
            file_mode = cred_path.stat().st_mode & 0o777
            self.assertEqual(dir_mode, 0o700)
            self.assertEqual(file_mode, 0o600)

            creds_store.clear()
            self.assertIsNone(creds_store.load())
            self.assertFalse(cred_path.exists())

    def test_05_full_cloud_job_lifecycle_offline_retry_cancel_and_revocation(self) -> None:
        edge_router = MockSupabaseEdgeRouter()
        status_pc, pc_body = edge_router.create_pairing_code("user-a-token", "Laptop Lab A")
        self.assertEqual(status_pc, 200)
        pairing_code = str(pc_body["pairing_code"])

        store = LocalDiagnosisStore(self._tmp_path / "agent_e2e.db")
        cred_store = AgentCredentialStore(
            storage_path=self._tmp_path / "creds_e2e.json",
            use_windows_keyring=False,
        )
        network_online = {"value": True}

        def edge_transport(
            url: str,
            method: str,
            headers: dict[str, str],
            body: dict[str, object] | None,
            _timeout: float,
        ) -> tuple[int, dict[str, object]]:
            if not network_online["value"]:
                raise ConnectionError("Simulated offline PC")
            return edge_router.handle_http(url, method, headers, body)

        sync_client = CloudSyncClient(
            store=store,
            credential_store=cred_store,
            transport=edge_transport,
        )
        self.addCleanup(sync_client.close)

        telemetry = _sample_high_temp_ram_telemetry()
        device_info = extract_safe_device_info(telemetry)
        paired = sync_client.pair_device(
            pairing_code=pairing_code,
            device_info=device_info,
            cloud_api_url="https://demo-project.supabase.co",
        )
        self.assertTrue(paired["paired"])
        self.assertEqual(paired["cloud_api_url"], "https://demo-project.supabase.co/functions/v1")
        device_id = paired["device_id"]

        # Single-use pairing code cannot be reused
        with self.assertRaises(RuntimeError):
            sync_client.pair_device(
                pairing_code=pairing_code,
                device_info=device_info,
                cloud_api_url="https://demo-project.supabase.co",
            )

        # Heartbeat sets Online
        hb = sync_client.send_heartbeat(device_info)
        self.assertTrue(hb["ok"])
        self.assertTrue(edge_router.devices[device_id]["is_online"])

        # Website user creates a diagnosis job -> Agent polls -> no double-claim
        job_status, created_job = edge_router.create_diagnosis_job(
            "user-a-token",
            device_id=device_id,
            category_id="suhu_daya",
            requested_symptoms=["G08", "G07"],
        )
        self.assertEqual(job_status, 201)
        job_id = str(created_job["id"])

        poll_1 = sync_client.poll_next_job()
        self.assertTrue(poll_1["ok"])
        assert isinstance(poll_1["job"], dict)
        self.assertEqual(poll_1["job"]["id"], job_id)

        poll_2 = sync_client.poll_next_job()
        self.assertTrue(poll_2["ok"])
        self.assertIsNone(poll_2["job"])

        # Transition job to running
        self.assertTrue(sync_client.update_job_status(job_id, "running"))
        self.assertEqual(edge_router.jobs[job_id]["status"], "running")

        # Simulate internet drop right before submitting result -> saved locally & flushed when reconnected
        network_online["value"] = False
        diagnosis = run_local_diagnosis(
            telemetry=telemetry,
            user_symptom_ids=["G08", "G07"],
            category_id="suhu_daya",
            device_id=device_id,
            job_id=job_id,
            consent_granted=True,
        )
        store.save_diagnosis(diagnosis)
        offline_sync = sync_client.flush_pending(limit=10)
        self.assertEqual(offline_sync["synced"], 0)
        self.assertEqual(offline_sync["failed"], 1)

        network_online["value"] = True
        online_sync = sync_client.flush_pending(limit=10, force_retry_failed=True)
        self.assertEqual(online_sync["synced"], 1)
        self.assertEqual(edge_router.jobs[job_id]["status"], "completed")
        self.assertEqual(edge_router.jobs[job_id]["result_id"], diagnosis["diagnosis_id"])

        # Idempotent replay returns duplicate=True
        creds = cred_store.load()
        assert creds is not None
        dup_status, dup_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-submit-result",
            "POST",
            {
                "Authorization": f"Bearer {creds['device_token']}",
                "X-Idempotency-Key": str(diagnosis["idempotency_key"]),
            },
            diagnosis,
        )
        self.assertEqual(dup_status, 200)
        self.assertTrue(dup_body["duplicate"])

        # Owner-only cancellation: User B cannot cancel User A's job, User A can cancel pending job
        _, pending_job = edge_router.create_diagnosis_job("user-a-token", device_id=device_id)
        pending_job_id = str(pending_job["id"])
        deny_cancel, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/cancel-diagnosis-job",
            "POST",
            {"Authorization": "Bearer user-b-token"},
            {"job_id": pending_job_id},
        )
        self.assertEqual(deny_cancel, 404)

        ok_cancel, cancel_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/cancel-diagnosis-job",
            "POST",
            {"Authorization": "Bearer user-a-token"},
            {"job_id": pending_job_id},
        )
        self.assertEqual(ok_cancel, 200)
        self.assertTrue(cancel_body["cancelled"])
        self.assertEqual(edge_router.jobs[pending_job_id]["status"], "cancelled")

        # Graceful Ctrl+C disconnect (revoke=False) marks offline without revoking credentials
        disc_offline = sync_client.disconnect_cloud(revoke=False)
        self.assertTrue(disc_offline["remote_acknowledged"])
        self.assertFalse(disc_offline["revoked"])
        self.assertEqual(edge_router.devices[device_id]["device_status"], "offline")
        self.assertIsNotNone(cred_store.load())

        # User B cannot revoke User A's device
        deny_revoke, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-disconnect",
            "POST",
            {"Authorization": "Bearer user-b-token"},
            {"device_id": device_id, "revoke": True},
        )
        self.assertEqual(deny_revoke, 404)

        # User A revokes device -> subsequent heartbeat/poll/submit rejected with 401
        ok_revoke, revoke_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-disconnect",
            "POST",
            {"Authorization": "Bearer user-a-token"},
            {"device_id": device_id, "revoke": True},
        )
        self.assertEqual(ok_revoke, 200)
        self.assertTrue(revoke_body["revoked"])

        hb_after = sync_client.send_heartbeat(device_info)
        self.assertFalse(hb_after["ok"])
        self.assertTrue(hb_after["revoked"])


if __name__ == "__main__":
    unittest.main()
