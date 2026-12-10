"""Pengujian end-to-end Diagnosis Lokal + Antrean SQLite + Sinkronisasi Supabase Edge Functions."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import secrets
import tempfile
import threading
import unittest
import urllib.request
import uuid

from agent.collectors.collector import HardwareCollector
from agent.credentials import AgentCredentialStore
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis
from agent.fact_processor import build_local_facts
from agent.local_server import AgentHttpServer
from agent.local_store import LocalDiagnosisStore, compute_backoff_seconds
from agent.security import PairingSessionManager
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
    """Mensimulasikan perilaku kontrak Supabase Edge Functions + RLS untuk pengujian lokal terisolasi."""

    def __init__(self) -> None:
        self.users: dict[str, str] = {"user-a-token": "user-a", "user-b-token": "user-b"}
        self.pairings: dict[str, dict[str, object]] = {}
        self.devices: dict[str, dict[str, object]] = {}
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

    def _authenticate_device(self, auth_header: str | None) -> dict[str, object] | None:
        if not auth_header or not auth_header.startswith("Bearer "):
            return None
        token = auth_header[7:].strip()
        token_hash = self._hash_secret(token)
        for device in self.devices.values():
            if device["device_token_hash"] == token_hash and device["device_status"] == "active":
                return device
        return None

    def handle_http(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: dict[str, object] | None,
    ) -> tuple[int, dict[str, object]]:
        auth_header = headers.get("Authorization")
        user_id = self.users.get(auth_header[7:].strip()) if auth_header and auth_header.startswith("Bearer ") else None

        if url.endswith("/functions/v1/device-pair") and method == "POST":
            raw_code = str((body or {}).get("pairing_code") or "").strip().upper()
            code_hash = self._hash_secret(raw_code)
            row = self.pairings.get(code_hash)
            if not row or row["used"]:
                return 401, {"detail": "Kode pairing tidak valid atau sudah digunakan."}
            row["used"] = True
            device_id = str(uuid.uuid4())
            device_token = f"fxt_dev_{secrets.token_urlsafe(24)}"
            self.devices[device_id] = {
                "id": device_id,
                "user_id": row["user_id"],
                "device_name": (body or {}).get("device_name") or row["device_label"] or "FixIt Windows PC",
                "operating_system": (body or {}).get("operating_system") or "Windows",
                "os_family": (body or {}).get("os_family") or "windows",
                "hostname": (body or {}).get("hostname") or "FIXIT-PC",
                "agent_version": (body or {}).get("agent_version") or AGENT_VERSION,
                "device_status": "active",
                "device_token_hash": self._hash_secret(device_token),
            }
            return 200, {
                "device_id": device_id,
                "device_token": device_token,
                "device_name": self.devices[device_id]["device_name"],
                "paired_at": "2026-12-10T08:01:00+00:00",
            }

        if url.endswith("/functions/v1/device-register") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid."}
            if (body or {}).get("agent_version"):
                device["agent_version"] = str((body or {})["agent_version"])
            return 200, {"device": {"id": device["id"], "agent_version": device["agent_version"]}}

        if url.endswith("/functions/v1/diagnosis-sync") and method == "POST":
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
                    "synced_at": "2026-12-10T08:02:00+00:00",
                    "duplicate": True,
                }
            self.idempotency_index[key] = diag_id
            self.diagnoses[diag_id] = {
                "id": diag_id,
                "user_id": device["user_id"],
                "device_id": device["id"],
                "knowledge_base_version": payload.get("knowledge_base_version"),
                "matched_rules": payload.get("matched_rules", []),
            }
            return 201, {
                "synced": True,
                "id": diag_id,
                "diagnosis_id": diag_id,
                "device_id": device["id"],
                "synced_at": "2026-12-10T08:02:00+00:00",
                "duplicate": False,
            }

        if url.endswith("/functions/v1/device-status") and method == "GET":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid."}
            count = sum(1 for d in self.diagnoses.values() if d["device_id"] == device["id"])
            return 200, {
                "scope": "device",
                "device": {"id": device["id"], "device_status": device["device_status"]},
                "total_synced_diagnoses": count,
            }

        if url.endswith("/functions/v1/device-disconnect") and method == "POST":
            device = self._authenticate_device(auth_header)
            target_id = str((body or {}).get("device_id") or (device["id"] if device else ""))
            target = self.devices.get(target_id)
            if not target:
                return 404, {"detail": "Perangkat tidak ditemukan."}
            if device and device["id"] != target["id"]:
                return 403, {"detail": "Forbidden"}
            if not device and target["user_id"] != user_id:
                return 404, {"detail": "Perangkat tidak dimiliki akun ini."}
            target["device_status"] = "revoked"
            target["device_token_hash"] = self._hash_secret(f"revoked:{secrets.token_hex(16)}")
            return 200, {"disconnected": True, "device_id": target_id}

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

    def test_02_local_forward_chaining_produces_versioned_diagnosis(self) -> None:
        telemetry = _sample_high_temp_ram_telemetry()
        diagnosis = run_local_diagnosis(
            telemetry=telemetry,
            user_symptom_ids=["G08", "G07"],
            consent_granted=True,
        )
        self.assertEqual(diagnosis["execution_mode"], "local_forward_chaining")
        self.assertEqual(diagnosis["agent_version"], AGENT_VERSION)
        self.assertEqual(diagnosis["knowledge_base_version"], KNOWLEDGE_BASE_VERSION)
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
        cred_path = self._tmp_path / "creds" / "credentials.json"
        creds_store = AgentCredentialStore(storage_path=cred_path, use_windows_keyring=False)
        backend = creds_store.save(
            {
                "device_id": "dev-123",
                "device_token": "fxt_dev_secret_token",
                "cloud_api_url": "https://demo.supabase.co/functions/v1/",
                "device_name": "Lab Windows PC",
            }
        )
        self.assertEqual(backend, "restricted_local_file")
        loaded = creds_store.load()
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(loaded["device_id"], "dev-123")
        self.assertEqual(loaded["cloud_api_url"], "https://demo.supabase.co/functions/v1")
        mode = cred_path.stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)

        creds_store.clear()
        self.assertIsNone(creds_store.load())

    def test_05_offline_diagnosis_retry_idempotent_supabase_edge_sync_and_revocation(self) -> None:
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

        telemetry = _sample_high_temp_ram_telemetry()
        paired = sync_client.pair_device(
            pairing_code=pairing_code,
            device_info=extract_safe_device_info(telemetry),
            cloud_api_url="https://demo-project.supabase.co",
        )
        self.assertTrue(paired["paired"])
        self.assertEqual(paired["cloud_api_url"], "https://demo-project.supabase.co/functions/v1")
        device_id = paired["device_id"]

        # Reusing the same single-use pairing code must fail
        with self.assertRaises(RuntimeError):
            sync_client.pair_device(
                pairing_code=pairing_code,
                device_info=extract_safe_device_info(telemetry),
                cloud_api_url="https://demo-project.supabase.co",
            )

        # Register device metadata heartbeat
        self.assertTrue(sync_client.register_device_metadata(extract_safe_device_info(telemetry)))

        # Run diagnosis while OFFLINE
        network_online["value"] = False
        diagnosis = run_local_diagnosis(
            telemetry=telemetry,
            user_symptom_ids=["G08", "G07"],
            device_id=device_id,
            consent_granted=True,
        )
        store.save_diagnosis(diagnosis)
        offline_sync = sync_client.flush_pending(limit=10)
        self.assertEqual(offline_sync["synced"], 0)
        self.assertEqual(offline_sync["failed"], 1)
        stored_offline = store.get_diagnosis(diagnosis["diagnosis_id"])
        assert stored_offline is not None
        self.assertEqual(stored_offline["sync_status"], "failed")
        self.assertEqual(stored_offline["retry_count"], 1)

        # Reconnect and flush pending -> syncs to diagnosis-sync
        network_online["value"] = True
        online_sync = sync_client.flush_pending(limit=10, force_retry_failed=True)
        self.assertEqual(online_sync["synced"], 1)
        self.assertEqual(online_sync["failed"], 0)
        stored_online = store.get_diagnosis(diagnosis["diagnosis_id"])
        assert stored_online is not None
        self.assertEqual(stored_online["sync_status"], "synced")

        # Duplicate upload with same idempotency_key returns duplicate=True
        creds = cred_store.load()
        assert creds is not None
        dup_status, dup_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/diagnosis-sync",
            "POST",
            {
                "Authorization": f"Bearer {creds['device_token']}",
                "X-Idempotency-Key": str(diagnosis["idempotency_key"]),
            },
            diagnosis,
        )
        self.assertEqual(dup_status, 200)
        self.assertTrue(dup_body["duplicate"])

        # Remote status reflects 1 synced diagnosis
        remote_status = sync_client.get_remote_status()
        assert remote_status is not None
        self.assertEqual(remote_status["total_synced_diagnoses"], 1)

        # User B cannot revoke User A's device
        deny_status, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/device-disconnect",
            "POST",
            {"Authorization": "Bearer user-b-token"},
            {"device_id": device_id},
        )
        self.assertEqual(deny_status, 404)

        # User A revokes device -> subsequent device upload rejected with 401
        ok_disc, disc_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/device-disconnect",
            "POST",
            {"Authorization": "Bearer user-a-token"},
            {"device_id": device_id},
        )
        self.assertEqual(ok_disc, 200)
        self.assertTrue(disc_body["disconnected"])

        diag_2 = run_local_diagnosis(telemetry=telemetry, device_id=device_id, consent_granted=True)
        revoked_status, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/diagnosis-sync",
            "POST",
            {"Authorization": f"Bearer {creds['device_token']}"},
            diag_2,
        )
        self.assertEqual(revoked_status, 401)

    def test_06_local_agent_http_diagnose_and_sync_status_endpoints(self) -> None:
        collector = HardwareCollector(min_interval_seconds=0.1)
        session_mgr = PairingSessionManager(initial_pairing_code="LOCL99")
        local_store = LocalDiagnosisStore(self._tmp_path / "http_agent_sync.db")
        cred_store = AgentCredentialStore(
            storage_path=self._tmp_path / "http_agent_creds.json",
            use_windows_keyring=False,
        )
        sync_client = CloudSyncClient(store=local_store, credential_store=cred_store)

        server = AgentHttpServer(
            ("127.0.0.1", 0),
            collector,
            session_mgr,
            local_store=local_store,
            sync_client=sync_client,
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            pair_req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/v1/pair",
                data=json.dumps({"pairing_code": "LOCL99", "consent_granted": True}).encode("utf-8"),
                headers={"Content-Type": "application/json", "Origin": "https://fixit-ten-orcin.vercel.app"},
                method="POST",
            )
            with urllib.request.urlopen(pair_req, timeout=3.0) as resp:
                pair_data = json.loads(resp.read().decode("utf-8"))
            token = pair_data["session_token"]

            diag_req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/v1/diagnose",
                data=json.dumps({"consent_granted": True, "symptom_ids": ["G01", "G02"]}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                    "Origin": "https://fixit-ten-orcin.vercel.app",
                },
                method="POST",
            )
            with urllib.request.urlopen(diag_req, timeout=4.0) as resp:
                diag_resp = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(diag_resp["sync_status"], "pending")
            self.assertEqual(diag_resp["diagnosis"]["execution_mode"], "local_forward_chaining")

            sync_req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/v1/sync-status",
                headers={"Authorization": f"Bearer {token}"},
                method="GET",
            )
            with urllib.request.urlopen(sync_req, timeout=3.0) as resp:
                sync_data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(sync_data["summary"]["pending"], 1)
            self.assertEqual(len(sync_data["recent_records"]), 1)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
