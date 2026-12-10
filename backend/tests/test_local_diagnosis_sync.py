"""Pengujian end-to-end Diagnosis Lokal + Antrean SQLite + Sinkronisasi Cloud FixIt."""

from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.request

from agent.collectors.collector import HardwareCollector
from agent.credentials import AgentCredentialStore
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis
from agent.fact_processor import build_local_facts
from agent.local_server import AgentHttpServer
from agent.local_store import LocalDiagnosisStore, compute_backoff_seconds
from agent.security import PairingSessionManager
from agent.sync_client import CloudSyncClient
from agent.version import AGENT_VERSION
from backend.app import cli_bridge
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


class TestLocalDiagnosisAndCloudSync(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._tmp_path = Path(self._tmpdir.name)
        self._orig_sqlite_env = os.environ.get("FIXIT_SQLITE_PATH")
        self.cloud_db_path = self._tmp_path / "cloud_fixit.db"
        os.environ["FIXIT_SQLITE_PATH"] = str(self.cloud_db_path)

    def tearDown(self) -> None:
        if self._orig_sqlite_env is None:
            os.environ.pop("FIXIT_SQLITE_PATH", None)
        else:
            os.environ["FIXIT_SQLITE_PATH"] = self._orig_sqlite_env
        self._tmpdir.cleanup()

    def _call_cloud_bridge(
        self,
        action: str,
        payload: dict[str, object] | None = None,
        bearer_token: str | None = None,
        idempotency_key: str | None = None,
    ) -> tuple[int, dict[str, object]]:
        req: dict[str, object] = {"action": action}
        if payload:
            req.update(payload)
        if bearer_token:
            req["auth_header"] = f"Bearer {bearer_token}"
        if idempotency_key:
            req["idempotency_key"] = idempotency_key
        return cli_bridge.handle_command(req)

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

        # Record tidak pernah terhapus otomatis saat gagal sinkron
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
                "cloud_api_url": "https://fixit-ten-orcin.vercel.app/",
                "device_name": "Lab Windows PC",
            }
        )
        self.assertEqual(backend, "restricted_local_file")
        loaded = creds_store.load()
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(loaded["device_id"], "dev-123")
        self.assertEqual(loaded["cloud_api_url"], "https://fixit-ten-orcin.vercel.app")
        mode = cred_path.stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)

        creds_store.clear()
        self.assertIsNone(creds_store.load())

    def test_05_offline_diagnosis_retry_idempotent_sync_and_user_isolation(self) -> None:
        # 1. Register User A & User B
        status_a, reg_a = self._call_cloud_bridge(
            "cloud_auth_register",
            {"email": "usera@example.com", "password": "PasswordKuat123", "display_name": "User A"},
        )
        self.assertEqual(status_a, 201)
        token_a = str(reg_a["access_token"])

        status_b, reg_b = self._call_cloud_bridge(
            "cloud_auth_register",
            {"email": "userb@example.com", "password": "PasswordKuat456", "display_name": "User B"},
        )
        self.assertEqual(status_b, 201)
        token_b = str(reg_b["access_token"])

        # 2. User A generates pairing code
        status_pc, pc_body = self._call_cloud_bridge(
            "cloud_devices_pairing_code",
            {"device_label": "Laptop Lab A"},
            bearer_token=token_a,
        )
        self.assertEqual(status_pc, 200)
        pairing_code = str(pc_body["pairing_code"])

        # 3. Agent pairs via CloudSyncClient backed by in-process cloud bridge transport
        store = LocalDiagnosisStore(self._tmp_path / "agent_e2e.db")
        cred_store = AgentCredentialStore(
            storage_path=self._tmp_path / "creds_e2e.json",
            use_windows_keyring=False,
        )
        network_online = {"value": True}

        def bridge_transport(
            url: str,
            _method: str,
            headers: dict[str, str],
            body: dict[str, object] | None,
            _timeout: float,
        ) -> tuple[int, dict[str, object]]:
            if not network_online["value"]:
                raise ConnectionError("Simulated offline PC")

            auth_header = headers.get("Authorization")
            idem_header = headers.get("X-Idempotency-Key")
            if url.endswith("/api/v1/auth/device/pair"):
                return cli_bridge.handle_command({"action": "cloud_devices_pair", **(body or {})})
            if url.endswith("/api/v1/diagnoses"):
                return cli_bridge.handle_command(
                    {
                        "action": "cloud_diagnoses_create",
                        "auth_header": auth_header,
                        "idempotency_key": idem_header,
                        "body": body or {},
                    }
                )
            if url.endswith("/api/v1/devices/disconnect"):
                return cli_bridge.handle_command(
                    {
                        "action": "cloud_devices_disconnect",
                        "auth_header": auth_header,
                        **(body or {}),
                    }
                )
            return 404, {"detail": "Not found"}

        sync_client = CloudSyncClient(
            store=store,
            credential_store=cred_store,
            transport=bridge_transport,
        )

        telemetry = _sample_high_temp_ram_telemetry()
        paired = sync_client.pair_device(
            pairing_code=pairing_code,
            device_info=extract_safe_device_info(telemetry),
            cloud_api_url="https://fixit-ten-orcin.vercel.app",
        )
        self.assertTrue(paired["paired"])
        device_id = paired["device_id"]

        # Reusing the same pairing code must fail
        with self.assertRaises(RuntimeError):
            sync_client.pair_device(
                pairing_code=pairing_code,
                device_info=extract_safe_device_info(telemetry),
                cloud_api_url="https://fixit-ten-orcin.vercel.app",
            )

        # 4. Run diagnosis while OFFLINE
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

        # 5. Reconnect and sync -> uploads cleanly
        network_online["value"] = True
        online_sync = sync_client.flush_pending(limit=10, force_retry_failed=True)
        self.assertEqual(online_sync["synced"], 1)
        self.assertEqual(online_sync["failed"], 0)
        stored_online = store.get_diagnosis(diagnosis["diagnosis_id"])
        assert stored_online is not None
        self.assertEqual(stored_online["sync_status"], "synced")

        # 6. Duplicate upload with same diagnosis_id/idempotency_key must stay idempotent
        creds = cred_store.load()
        assert creds is not None
        dup_status, dup_body = self._call_cloud_bridge(
            "cloud_diagnoses_create",
            {"body": diagnosis},
            bearer_token=creds["device_token"],
            idempotency_key=diagnosis["idempotency_key"],
        )
        self.assertEqual(dup_status, 200)
        self.assertTrue(dup_body["duplicate"])

        # User A sees exactly 1 diagnosis with full matched rules from local Forward Chaining
        s_list_a, list_a = self._call_cloud_bridge("cloud_diagnoses_list", bearer_token=token_a)
        self.assertEqual(s_list_a, 200)
        self.assertEqual(len(list_a["items"]), 1)
        diag_item = list_a["items"][0]
        self.assertEqual(diag_item["id"], diagnosis["diagnosis_id"])
        self.assertEqual(diag_item["knowledge_base_version"], KNOWLEDGE_BASE_VERSION)

        s_det_a, det_a = self._call_cloud_bridge(
            "cloud_diagnoses_detail",
            {"diagnosis_id": diagnosis["diagnosis_id"]},
            bearer_token=token_a,
        )
        self.assertEqual(s_det_a, 200)
        self.assertEqual(len(det_a["matched_rules"]), len(diagnosis["matched_rules"]))

        # 7. User B isolation check (User B cannot view User A's devices or diagnosis)
        s_dev_b, dev_b = self._call_cloud_bridge("cloud_devices_list", bearer_token=token_b)
        self.assertEqual(s_dev_b, 200)
        self.assertEqual(len(dev_b["devices"]), 0)

        s_det_b, _ = self._call_cloud_bridge(
            "cloud_diagnoses_detail",
            {"diagnosis_id": diagnosis["diagnosis_id"]},
            bearer_token=token_b,
        )
        self.assertEqual(s_det_b, 404)

        # 8. Revoke device token -> subsequent upload must be rejected (401)
        s_disc, disc_body = self._call_cloud_bridge(
            "cloud_devices_disconnect",
            {"device_id": device_id},
            bearer_token=token_a,
        )
        self.assertEqual(s_disc, 200)
        self.assertTrue(disc_body["disconnected"])

        diag_2 = run_local_diagnosis(telemetry=telemetry, device_id=device_id, consent_granted=True)
        s_revoked, _ = self._call_cloud_bridge(
            "cloud_diagnoses_create",
            {"body": diag_2},
            bearer_token=creds["device_token"],
        )
        self.assertEqual(s_revoked, 401)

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
            # Pair local browser session
            pair_req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/v1/pair",
                data=json.dumps({"pairing_code": "LOCL99", "consent_granted": True}).encode("utf-8"),
                headers={"Content-Type": "application/json", "Origin": "https://fixit-ten-orcin.vercel.app"},
                method="POST",
            )
            with urllib.request.urlopen(pair_req, timeout=3.0) as resp:
                pair_data = json.loads(resp.read().decode("utf-8"))
            token = pair_data["session_token"]

            # Run local diagnosis via Agent HTTP endpoint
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

            # Verify sync-status reflects saved local record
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
