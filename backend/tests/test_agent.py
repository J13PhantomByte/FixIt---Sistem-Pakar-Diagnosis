"""Pengujian unit untuk FixIt Diagnostic Agent HTTPS-only worker, kolektor hardware, dan Forward Chaining."""

from __future__ import annotations

import json
import logging
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from agent.collectors.base import classify_threshold
from agent.collectors.collector import HardwareCollector
from agent.credentials import AgentCredentialStore
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis
from agent.local_store import LocalDiagnosisStore
from agent.main import execute_claimed_job, main as agent_main, run_worker_loop
from agent.sync_client import (
    CloudSyncClient,
    compute_poll_backoff,
    normalize_edge_functions_base_url,
    redact_secrets,
    validate_cloud_base_url,
)
from backend.app.engine.telemetry_mapper import (
    diagnose_from_telemetry,
    validate_telemetry_payload_stdlib,
)


class TestCloudDiagnosticAgent(unittest.TestCase):
    def _sample_telemetry(self, **overrides: dict) -> dict:
        base = {
            "collected_at": "2026-12-10T04:00:00+00:00",
            "agent_version": "2.0.0",
            "cpu": {
                "processor_name": "Intel Core i5-1240P",
                "utilization_percent": 18.0,
                "physical_cores": 4,
                "logical_cores": 8,
                "frequency_mhz": 2400.0,
                "temperature_celsius": 54.0,
                "status": "normal",
                "temperature_status": "normal",
            },
            "ram": {
                "total_gb": 16.0,
                "used_gb": 5.5,
                "available_gb": 10.5,
                "utilization_percent": 34.4,
                "status": "normal",
            },
            "storage": {
                "disk_model": "NVMe SSD",
                "mount_point": "C:\\",
                "total_gb": 512.0,
                "used_gb": 180.0,
                "available_gb": 332.0,
                "utilization_percent": 35.2,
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
                "download_kbps": 45.0,
                "status": "normal",
            },
            "system": {
                "os_family": "windows",
                "os_name": "Windows 11",
                "os_version": "10.0.22631",
                "hostname": "FIXIT-PC",
                "architecture": "AMD64",
                "uptime_seconds": 3600,
            },
        }
        for k, v in overrides.items():
            base[k] = {**base[k], **v}
        return base

    def test_01_hardware_collector_reads_real_system_without_fake_sensors(self) -> None:
        collector = HardwareCollector(min_interval_seconds=0.1)
        snap = collector.collect(force_refresh=True).to_dict()

        self.assertIn("collected_at", snap)
        self.assertIn("agent_version", snap)
        self.assertGreater(snap["ram"]["total_gb"], 0.0)
        self.assertGreater(snap["storage"]["total_gb"], 0.0)
        self.assertTrue(snap["system"]["os_name"])
        self.assertTrue(snap["system"]["architecture"])

        if snap["cpu"]["temperature_celsius"] is None:
            self.assertIn(snap["cpu"]["temperature_status"], ("unsupported", "unknown"))
        if not snap["battery"]["present"]:
            self.assertIsNone(snap["battery"]["percent"])
            self.assertEqual(snap["battery"]["status"], "unsupported")

    def test_02_threshold_classification_states(self) -> None:
        self.assertEqual(classify_threshold(None, 75.0, 90.0), "unsupported")
        self.assertEqual(classify_threshold(42.0, 75.0, 90.0), "normal")
        self.assertEqual(classify_threshold(80.0, 75.0, 90.0), "warning")
        self.assertEqual(classify_threshold(95.0, 75.0, 90.0), "critical")

    def test_03_telemetry_validation_rejects_missing_consent_or_invalid_ranges(self) -> None:
        valid_snap = self._sample_telemetry()
        ok_no_consent, msg_no_consent = validate_telemetry_payload_stdlib(
            {"consent_granted": False, "telemetry": valid_snap}
        )
        self.assertFalse(ok_no_consent)
        self.assertIsNotNone(msg_no_consent)

        bad_cpu = self._sample_telemetry(cpu={"utilization_percent": 150.0})
        ok_bad_cpu, msg_bad_cpu = validate_telemetry_payload_stdlib(
            {"consent_granted": True, "telemetry": bad_cpu}
        )
        self.assertFalse(ok_bad_cpu)
        self.assertIsNotNone(msg_bad_cpu)

    def test_04_telemetry_rules_forward_chaining_matches_and_no_match(self) -> None:
        overload = self._sample_telemetry(
            cpu={"utilization_percent": 94.0, "status": "critical"},
            ram={"utilization_percent": 91.0, "status": "critical"},
        )
        res_r13 = diagnose_from_telemetry(overload)
        self.assertEqual(res_r13["status"], "full_match")
        rule_ids = [r["rule_id"] for r in res_r13["matched_rules"]]
        self.assertIn("R13", rule_ids)
        self.assertEqual(res_r13["source_type"], "telemetry")
        self.assertTrue(len(res_r13["evidence"]) >= 2)

        disk_mem = self._sample_telemetry(
            storage={"utilization_percent": 95.0, "status": "critical"},
            ram={"utilization_percent": 80.0, "status": "warning"},
        )
        res_r14 = diagnose_from_telemetry(disk_mem)
        self.assertIn("R14", [r["rule_id"] for r in res_r14["matched_rules"]])

        thermal = self._sample_telemetry(
            cpu={
                "utilization_percent": 82.0,
                "frequency_mhz": 800.0,
                "temperature_celsius": 91.5,
                "status": "warning",
                "temperature_status": "critical",
            }
        )
        res_r15 = diagnose_from_telemetry(thermal)
        self.assertIn("R15", [r["rule_id"] for r in res_r15["matched_rules"]])

        normal = self._sample_telemetry()
        res_ok = diagnose_from_telemetry(normal)
        self.assertEqual(res_ok["status"], "no_match")
        self.assertEqual(res_ok["matched_rules"], [])
        self.assertTrue(res_ok["summary_message"].startswith("Tidak ada aturan diagnosis yang cocok."))
        self.assertGreaterEqual(len(res_ok["unsupported_sensors"]), 1)

    def test_05_https_only_cloud_url_validation_and_secret_redaction(self) -> None:
        self.assertEqual(
            normalize_edge_functions_base_url("https://abcd1234.supabase.co/"),
            "https://abcd1234.supabase.co/functions/v1",
        )
        self.assertEqual(
            normalize_edge_functions_base_url("https://abcd1234.supabase.co/functions/v1"),
            "https://abcd1234.supabase.co/functions/v1",
        )

        for bad_url in (
            "",
            "http://abcd1234.supabase.co",
            "http://127.0.0.1:54321",
            "https://localhost:54321",
            "https://127.0.0.1:47200",
        ):
            with self.assertRaises(ValueError):
                validate_cloud_base_url(bad_url)

        redacted = redact_secrets("Error Bearer eyJhbGci.123.abc with token fxt_dev_secret999")
        self.assertNotIn("eyJhbGci", redacted)
        self.assertNotIn("fxt_dev_secret999", redacted)
        self.assertIn("[REDACTED]", redacted)

    def test_06_exponential_poll_backoff_bounds(self) -> None:
        self.assertEqual(compute_poll_backoff(0, 2.5), 2.5)
        self.assertEqual(compute_poll_backoff(1, 2.5), 2.5)
        self.assertEqual(compute_poll_backoff(2, 2.5), 5.0)
        self.assertEqual(compute_poll_backoff(3, 2.5), 10.0)
        self.assertEqual(compute_poll_backoff(4, 2.5), 20.0)
        self.assertEqual(compute_poll_backoff(10, 2.5), 30.0)

    def test_07_agent_cli_self_check_and_unpaired_startup_without_http_server(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        proc = subprocess.run(
            [sys.executable, "agent/main.py", "--self-check"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        snap = json.loads(proc.stdout)
        self.assertIn("system", snap)
        self.assertIn("ram", snap)

        # Tidak ada lagi argumen --port / server lokal; proses tanpa pairing harus keluar bersih (exit 1)
        import os

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate

        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                old_home = os.environ.get("HOME")
                old_userprofile = os.environ.get("USERPROFILE")
                old_local = os.environ.get("LOCALAPPDATA")
                os.environ["HOME"] = tmp_dir
                os.environ["USERPROFILE"] = tmp_dir
                os.environ["LOCALAPPDATA"] = tmp_dir
                try:
                    env_code = agent_main(["--no-pause"])
                    self.assertEqual(env_code, 1)
                    self.assertEqual(agent_logger.handlers, [])
                    expected_log = (
                        Path(tmp_dir) / "FixItDiagnosticAgent" / "agent.log"
                        if os.name == "nt"
                        else Path(tmp_dir) / ".fixit-agent" / "agent.log"
                    )
                    self.assertTrue(expected_log.exists())
                finally:
                    if old_home is None:
                        os.environ.pop("HOME", None)
                    else:
                        os.environ["HOME"] = old_home
                    if old_userprofile is None:
                        os.environ.pop("USERPROFILE", None)
                    else:
                        os.environ["USERPROFILE"] = old_userprofile
                    if old_local is None:
                        os.environ.pop("LOCALAPPDATA", None)
                    else:
                        os.environ["LOCALAPPDATA"] = old_local
                self.assertFalse((repo_root / "agent" / "local_server.py").exists())
                self.assertFalse((repo_root / "agent" / "fastapi_app.py").exists())
                self.assertFalse((repo_root / "agent" / "windows_tray.py").exists())
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate

    def test_08_worker_loop_claims_executes_job_and_disconnects_offline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            store = LocalDiagnosisStore(tmp_path / "worker.db")
            creds = AgentCredentialStore(storage_path=tmp_path / "creds.json", use_windows_keyring=False)
            creds.save(
                {
                    "device_id": "dev-worker-1",
                    "device_token": "fxt_dev_worker_secret",
                    "cloud_api_url": "https://demo.supabase.co/functions/v1",
                    "device_name": "Worker PC",
                }
            )

            events: list[tuple[str, dict]] = []
            jobs_queue = [
                {
                    "id": "job-101",
                    "category_id": None,
                    "requested_symptoms": ["G01"],
                }
            ]

            def mock_transport(
                url: str,
                method: str,
                _headers: dict[str, str],
                body: dict | None,
                _timeout: float,
            ) -> tuple[int, dict]:
                endpoint = url.rsplit("/", 1)[-1]
                events.append((f"{method}:{endpoint}", body or {}))
                if endpoint == "agent-heartbeat":
                    return 200, {"ok": True, "poll_interval_seconds": 2.0, "heartbeat_interval_seconds": 20.0}
                if endpoint == "agent-poll-jobs":
                    job = jobs_queue.pop(0) if jobs_queue else None
                    return 200, {"job": job, "poll_interval_seconds": 2.0}
                if endpoint == "agent-update-job":
                    return 200, {"updated": True}
                if endpoint == "agent-submit-result":
                    return 201, {"synced": True, "synced_at": "2026-12-10T09:00:00+00:00"}
                if endpoint == "agent-disconnect":
                    return 200, {"disconnected": True, "revoked": bool((body or {}).get("revoke"))}
                return 404, {"detail": "Unknown"}

            collector = HardwareCollector(min_interval_seconds=0.1)
            device_info = extract_safe_device_info(self._sample_telemetry())
            client = CloudSyncClient(store=store, credential_store=creds, transport=mock_transport)
            stop_event = threading.Event()
            logger = logging.getLogger("test.agent.worker")

            try:
                exit_code = run_worker_loop(
                    collector=collector,
                    local_store=store,
                    sync_client=client,
                    device_info=device_info,
                    poll_interval_seconds=2.0,
                    heartbeat_interval_seconds=20.0,
                    stop_event=stop_event,
                    logger=logger,
                    max_iterations=2,
                )
                self.assertEqual(exit_code, 0)
                endpoints_called = [ev[0] for ev in events]
                self.assertIn("POST:agent-heartbeat", endpoints_called)
                self.assertIn("POST:agent-poll-jobs", endpoints_called)
                self.assertIn("POST:agent-update-job", endpoints_called)
                self.assertIn("POST:agent-submit-result", endpoints_called)
                self.assertEqual(endpoints_called[-1], "POST:agent-disconnect")
                self.assertFalse(events[-1][1].get("revoke"))
                # Kredensial tetap ada setelah Ctrl+C offline disconnect (tidak revoked)
                self.assertIsNotNone(creds.load())
            finally:
                client.close()

            # Pastikan execute_claimed_job melaporkan kegagalan secara aman jika terjadi error
            def failing_transport(
                url: str,
                method: str,
                _headers: dict[str, str],
                body: dict | None,
                _timeout: float,
            ) -> tuple[int, dict]:
                events.append((f"FAIL:{method}:{url.rsplit('/', 1)[-1]}", body or {}))
                return 500, {"detail": "Cloud error"}

            fail_client = CloudSyncClient(store=store, credential_store=creds, transport=failing_transport)
            try:
                ok = execute_claimed_job(
                    job={"id": "job-fail-1", "requested_symptoms": []},
                    collector=collector,
                    local_store=store,
                    sync_client=fail_client,
                    device_id="dev-worker-1",
                    logger=logger,
                )
                self.assertFalse(ok)
                self.assertGreaterEqual(store.get_sync_summary()["unsynced_total"], 1)
            finally:
                fail_client.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
