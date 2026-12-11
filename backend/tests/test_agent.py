"""Pengujian unit untuk FixIt Diagnostic Agent HTTPS-only worker, kolektor hardware, dan Forward Chaining."""

from __future__ import annotations

import io
import json
import logging
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from agent.collectors.base import classify_threshold
from agent.collectors.collector import HardwareCollector
from agent.credentials import AgentCredentialStore, load_or_create_device_uuid
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis
from agent.local_store import LocalDiagnosisStore
from agent.main import (
    execute_claimed_job,
    main as agent_main,
    parse_claim_uri,
    run_worker_loop,
    validate_claim_token,
)
from agent.sync_client import (  # noqa: E402
    CloudAuthenticationError,
    CloudConfigurationError,
    CloudDatabaseError,
    CloudEdgeFunctionError,
    CloudNetworkError,
    CloudResponseSchemaError,
    CloudSyncClient,
    DeviceConflictError,
    compute_poll_backoff,
    format_cloud_exception,
    normalize_edge_functions_base_url,
    redact_response_body,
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
                    from unittest.mock import patch

                    with (
                        patch("agent.credentials._win_read_generic_credential", return_value=None),
                        patch("agent.credentials._win_write_generic_credential", return_value=False),
                        patch("agent.credentials._win_delete_generic_credential", return_value=False),
                        patch("agent.config.load_embedded_public_config", return_value={}),
                        patch("agent.config.load_bundled_build_config", return_value={}),
                        patch("agent.config.load_dev_dotenv_config", return_value={}),
                    ):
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

    def test_09_zero_config_startup_auto_registers_runs_diagnosis_and_opens_claim_url(self) -> None:
        import os
        from unittest.mock import patch

        redacted = redact_secrets(
            "claim=fxt_claim_abc123 guest=fxt_guest_xyz789 dev=fxt_dev_tok000 Bearer jwt.tok.1"
        )
        self.assertNotIn("fxt_claim_abc123", redacted)
        self.assertNotIn("fxt_guest_xyz789", redacted)
        self.assertNotIn("fxt_dev_tok000", redacted)
        self.assertNotIn("jwt.tok.1", redacted)

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate

        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                tmp_path = Path(tmp_dir)
                uuid_1 = load_or_create_device_uuid(tmp_path / "device_identity.json")
                uuid_2 = load_or_create_device_uuid(tmp_path / "device_identity.json")
                self.assertEqual(uuid_1, uuid_2)

                old_env = {
                    k: os.environ.get(k)
                    for k in (
                        "HOME",
                        "USERPROFILE",
                        "LOCALAPPDATA",
                        "FIXIT_WEB_DASHBOARD_URL",
                        "FIXIT_WEB_URL",
                        "FIXIT_SUPABASE_URL",
                    )
                }
                os.environ["HOME"] = tmp_dir
                os.environ["USERPROFILE"] = tmp_dir
                os.environ["LOCALAPPDATA"] = tmp_dir
                os.environ["FIXIT_WEB_DASHBOARD_URL"] = "https://fixit-sistem-pakar-diagnosis.vercel.app"
                os.environ.pop("FIXIT_WEB_URL", None)
                os.environ.pop("FIXIT_SUPABASE_URL", None)

                opened_urls: list[str] = []
                reg_calls: list[dict] = []

                def fake_register(
                    _self: CloudSyncClient,
                    device_uuid: str,
                    device_info: dict,
                    cloud_api_url: str | None = None,
                    device_name: str | None = None,
                    telemetry_snapshot: dict | None = None,
                    issue_claim_token: bool = True,
                ) -> dict:
                    reg_calls.append(
                        {
                            "device_uuid": device_uuid,
                            "cloud_api_url": cloud_api_url,
                            "telemetry_snapshot": telemetry_snapshot,
                            "issue_claim_token": issue_claim_token,
                        }
                    )
                    _self.credential_store.save(
                        {
                            "device_id": "dev-zc-1",
                            "device_uuid": device_uuid,
                            "device_token": "fxt_dev_zero_config_secret_123",
                            "credential_version": 1,
                            "cloud_api_url": "https://demo.supabase.co/functions/v1",
                            "device_name": device_name or device_info.get("hostname") or "FixIt PC",
                            "claim_status": "unclaimed",
                        }
                    )
                    return {
                        "registered": True,
                        "device_id": "dev-zc-1",
                        "device_uuid": device_uuid,
                        "device_name": "FixIt PC",
                        "claim_status": "unclaimed",
                        "claim_token": "fxt_claim_secret_browser_token_456",
                        "credential_backend": "restricted_local_file",
                    }

                def fake_worker_loop(**kwargs: object) -> int:
                    self.assertIsNotNone(kwargs.get("initial_telemetry"))
                    self.assertIsNone(kwargs.get("pending_cloud_url"))
                    return 0

                telemetry_calls: list[dict] = []

                def fake_submit(
                    _self: CloudSyncClient,
                    telemetry: dict,
                    **kwargs: object,
                ) -> dict:
                    telemetry_calls.append({"telemetry": telemetry, "kwargs": kwargs})
                    return {
                        "report_id": "rep-zc-1",
                        "risk_level": "rendah",
                        "matched_rules": [],
                        "synced_at": "2026-12-11T10:00:00+00:00",
                    }

                try:
                    with (
                        patch("agent.credentials._win_read_generic_credential", return_value=None),
                        patch("agent.credentials._win_write_generic_credential", return_value=False),
                        patch("agent.credentials._win_delete_generic_credential", return_value=False),
                        patch.object(CloudSyncClient, "register_anonymous_device", fake_register),
                        patch.object(CloudSyncClient, "submit_telemetry", fake_submit),
                        patch.object(
                            CloudSyncClient,
                            "flush_pending",
                            return_value={"attempted": 1, "synced": 1, "failed": 0},
                        ),
                        patch("agent.main.webbrowser.open", side_effect=lambda u, new=2: opened_urls.append(u) or True),
                        patch("agent.main.run_worker_loop", side_effect=fake_worker_loop),
                    ):
                        code = agent_main(["--cloud-url", "https://demo.supabase.co"])
                        self.assertEqual(code, 0)

                    self.assertEqual(len(reg_calls), 1)
                    self.assertTrue(reg_calls[0]["issue_claim_token"])
                    self.assertIsNotNone(reg_calls[0]["telemetry_snapshot"])
                    self.assertEqual(len(telemetry_calls), 1)
                    self.assertEqual(
                        opened_urls,
                        ["https://fixit-sistem-pakar-diagnosis.vercel.app/#agent?claim=fxt_claim_secret_browser_token_456"],
                    )

                    log_file = (
                        Path(tmp_dir) / "FixItDiagnosticAgent" / "agent.log"
                        if os.name == "nt"
                        else Path(tmp_dir) / ".fixit-agent" / "agent.log"
                    )
                    self.assertTrue(log_file.exists())
                    log_text = log_file.read_text(encoding="utf-8")
                    self.assertNotIn("fxt_claim_secret_browser_token_456", log_text)
                    self.assertNotIn("fxt_dev_zero_config_secret_123", log_text)
                finally:
                    for key, val in old_env.items():
                        if val is None:
                            os.environ.pop(key, None)
                        else:
                            os.environ[key] = val
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate

    def test_10_offline_zero_config_startup_queues_diagnosis_and_flushes_on_reconnect(self) -> None:
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            store = LocalDiagnosisStore(tmp_path / "offline_zc.db")
            creds = AgentCredentialStore(storage_path=tmp_path / "creds.json", use_windows_keyring=False)
            initial_snap = self._sample_telemetry()
            initial_diag = run_local_diagnosis(initial_snap, consent_granted=True)
            store.save_diagnosis(initial_diag)

            attempts = {"reg": 0}
            events: list[tuple[str, dict]] = []

            def retry_transport(
                url: str,
                method: str,
                _headers: dict[str, str],
                body: dict | None,
                _timeout: float,
            ) -> tuple[int, dict]:
                endpoint = url.rsplit("/", 1)[-1]
                events.append((f"{method}:{endpoint}", body or {}))
                if endpoint == "agent-register-anonymous-device":
                    attempts["reg"] += 1
                    if attempts["reg"] == 1:
                        raise ConnectionError("Offline saat startup")
                    return 201, {
                        "device_id": "dev-retry-1",
                        "device_token": "fxt_dev_retry_token_1",
                        "credential_version": 1,
                        "claim_status": "unclaimed",
                        "device_name": "Retry PC",
                    }
                if endpoint == "agent-heartbeat":
                    return 200, {"ok": True, "claim_status": "unclaimed"}
                if endpoint == "agent-submit-result":
                    return 201, {"synced": True, "synced_at": "2026-12-10T10:00:00+00:00"}
                if endpoint == "agent-poll-jobs":
                    return 200, {"job": None, "poll_interval_seconds": 2.0}
                if endpoint == "agent-disconnect":
                    return 200, {"disconnected": True, "revoked": False}
                return 404, {"detail": "Unknown"}

            collector = HardwareCollector(min_interval_seconds=0.1)
            device_info = extract_safe_device_info(initial_snap)
            client = CloudSyncClient(store=store, credential_store=creds, transport=retry_transport)
            logger = logging.getLogger("test.agent.offline_zc")

            try:
                with patch("agent.main.compute_poll_backoff", return_value=0.01):
                    code = run_worker_loop(
                        collector=collector,
                        local_store=store,
                        sync_client=client,
                        device_info=device_info,
                        poll_interval_seconds=2.0,
                        heartbeat_interval_seconds=20.0,
                        stop_event=threading.Event(),
                        logger=logger,
                        max_iterations=3,
                        initial_telemetry=initial_snap,
                        no_browser=True,
                        pending_device_uuid="11111111-2222-4333-8444-555555555555",
                        pending_cloud_url="https://demo.supabase.co",
                        device_name="Retry PC",
                    )
                self.assertEqual(code, 0)
                self.assertEqual(attempts["reg"], 2)
                self.assertEqual(store.get_sync_summary()["synced"], 1)
                self.assertEqual(store.get_sync_summary()["unsynced_total"], 0)
                hb_call = next(body for name, body in events if name == "POST:agent-heartbeat")
                self.assertIn("telemetry_snapshot", hb_call)
            finally:
                client.close()

            # Pastikan 409 DeviceConflictError menghentikan worker dengan exit code 1
            creds.clear()

            def conflict_transport(
                url: str,
                _method: str,
                _headers: dict[str, str],
                _body: dict | None,
                _timeout: float,
            ) -> tuple[int, dict]:
                if url.endswith("agent-register-anonymous-device"):
                    return 409, {"detail": "UUID perangkat sudah terdaftar aktif."}
                return 404, {"detail": "Unknown"}

            conflict_client = CloudSyncClient(store=store, credential_store=creds, transport=conflict_transport)
            try:
                conflict_code = run_worker_loop(
                    collector=collector,
                    local_store=store,
                    sync_client=conflict_client,
                    device_info=device_info,
                    poll_interval_seconds=2.0,
                    heartbeat_interval_seconds=20.0,
                    stop_event=threading.Event(),
                    logger=logger,
                    max_iterations=1,
                    no_browser=True,
                    pending_device_uuid="11111111-2222-4333-8444-555555555555",
                    pending_cloud_url="https://demo.supabase.co",
                )
                self.assertEqual(conflict_code, 1)
            finally:
                conflict_client.close()

    def test_11_embedded_and_packaged_supabase_configuration_loading_and_priority(self) -> None:
        import io
        import os
        from unittest.mock import patch

        from agent.config import resolve_cloud_config
        from agent.embedded_config import EMBEDDED_PUBLIC_CLOUD_CONFIG
        from agent.prepare_build_config import generate_build_config

        # 1. Default embedded public configuration loads without .env or environment variables
        clean_env = {
            k: os.environ.get(k)
            for k in (
                "FIXIT_SUPABASE_URL",
                "FIXIT_SUPABASE_PUBLISHABLE_KEY",
                "FIXIT_SUPABASE_ANON_KEY",
                "VITE_SUPABASE_URL",
                "VITE_SUPABASE_PUBLISHABLE_KEY",
                "VITE_SUPABASE_ANON_KEY",
                "FIXIT_WEB_DASHBOARD_URL",
                "FIXIT_WEB_URL",
            )
        }
        for k in clean_env:
            os.environ.pop(k, None)

        try:
            with patch("agent.config.load_bundled_build_config", return_value={}):
                cfg = resolve_cloud_config()
            self.assertEqual(cfg["supabase_url"], "https://uzhgqasjjncnyqxypdvt.supabase.co")
            self.assertEqual(
                cfg["supabase_publishable_key"],
                "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
            )
            self.assertEqual(cfg["web_dashboard_url"], "https://fixit-sistem-pakar-diagnosis.vercel.app")
            self.assertEqual(cfg["config_source"], "embedded_build_config")
            self.assertNotIn("service_role", json.dumps(EMBEDDED_PUBLIC_CLOUD_CONFIG).lower())

            # Empty env vars must NEVER override valid embedded production config
            os.environ["FIXIT_SUPABASE_URL"] = ""
            os.environ["FIXIT_SUPABASE_PUBLISHABLE_KEY"] = ""
            os.environ["FIXIT_WEB_DASHBOARD_URL"] = ""
            with patch("agent.config.load_bundled_build_config", return_value={}):
                cfg_empty_env = resolve_cloud_config()
            self.assertEqual(cfg_empty_env["supabase_url"], "https://uzhgqasjjncnyqxypdvt.supabase.co")
            self.assertEqual(
                cfg_empty_env["supabase_publishable_key"],
                "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
            )
            self.assertEqual(
                cfg_empty_env["web_dashboard_url"],
                "https://fixit-sistem-pakar-diagnosis.vercel.app",
            )

            # 2. Priority check: Embedded build-time config beats dev dotenv & env vars
            os.environ["FIXIT_SUPABASE_URL"] = "https://env-dev.supabase.co"
            with (
                patch("agent.config.load_bundled_build_config", return_value={"supabase_url": "https://bundled.supabase.co", "supabase_publishable_key": "sb_publishable_bundled"}),
                patch("agent.config.load_dev_dotenv_config", return_value={"supabase_url": "https://dotenv.supabase.co"}),
            ):
                bundled_cfg = resolve_cloud_config()
                self.assertEqual(bundled_cfg["supabase_url"], "https://bundled.supabase.co")
                self.assertEqual(bundled_cfg["config_source"], "bundled_build_config")

            with (
                patch("agent.config.load_bundled_build_config", return_value={}),
                patch("agent.config.load_embedded_public_config", return_value={}),
                patch("agent.config.load_dev_dotenv_config", return_value={"supabase_url": "https://dotenv.supabase.co", "supabase_publishable_key": "sb_publishable_dotenv"}),
            ):
                dotenv_cfg = resolve_cloud_config()
                self.assertEqual(dotenv_cfg["supabase_url"], "https://dotenv.supabase.co")
                self.assertEqual(dotenv_cfg["config_source"], "dev_dotenv")

            with (
                patch("agent.config.load_bundled_build_config", return_value={}),
                patch("agent.config.load_embedded_public_config", return_value={}),
                patch("agent.config.load_dev_dotenv_config", return_value={}),
            ):
                env_cfg = resolve_cloud_config()
                self.assertEqual(env_cfg["supabase_url"], "https://env-dev.supabase.co")
                self.assertEqual(env_cfg["config_source"], "dev_env")

            # 3. Missing configuration during development returns missing & exits 1 on --check-config
            os.environ.pop("FIXIT_SUPABASE_URL", None)
            missing_stdout = io.StringIO()
            with (
                patch("agent.config.load_bundled_build_config", return_value={}),
                patch("agent.config.load_embedded_public_config", return_value={}),
                patch("agent.config.load_dev_dotenv_config", return_value={}),
                patch("sys.stdout", missing_stdout),
            ):
                missing_cfg = resolve_cloud_config()
                self.assertEqual(missing_cfg["supabase_url"], "")
                self.assertEqual(missing_cfg["config_source"], "missing")
                self.assertEqual(agent_main(["--check-config"]), 1)
            missing_json = json.loads(missing_stdout.getvalue())
            self.assertEqual(missing_json["config_source"], "missing")
            self.assertFalse(missing_json["cloud_url_valid"])

            # 4. Packaged EXE simulation (sys.frozen=True, sys._MEIPASS with agent/build_config.json, NO .env, hostile env vars ignored)
            with tempfile.TemporaryDirectory() as meipass_dir:
                bundled_path = Path(meipass_dir) / "agent" / "build_config.json"
                embedded_mod_copy = Path(meipass_dir) / "embedded_config.py"
                generated = generate_build_config(
                    bundled_path,
                    embedded_module_path=embedded_mod_copy,
                    update_embedded_module=True,
                )
                self.assertEqual(generated["supabase_url"], "https://uzhgqasjjncnyqxypdvt.supabase.co")
                self.assertEqual(
                    generated["web_dashboard_url"],
                    "https://fixit-sistem-pakar-diagnosis.vercel.app",
                )
                raw_generated = bundled_path.read_text(encoding="utf-8")
                self.assertNotIn("service_role", raw_generated.lower())
                self.assertNotIn("sb_secret_", raw_generated.lower())
                self.assertIn("fixit-sistem-pakar-diagnosis.vercel.app", embedded_mod_copy.read_text(encoding="utf-8"))

                os.environ["FIXIT_SUPABASE_URL"] = "http://evil-override.local"
                os.environ["FIXIT_SUPABASE_PUBLISHABLE_KEY"] = "service_role_should_be_ignored"

                stdout_buf = io.StringIO()
                with (
                    patch.object(sys, "frozen", True, create=True),
                    patch.object(sys, "_MEIPASS", meipass_dir, create=True),
                    patch("sys.stdout", stdout_buf),
                ):
                    frozen_cfg = resolve_cloud_config()
                    self.assertEqual(frozen_cfg["supabase_url"], "https://uzhgqasjjncnyqxypdvt.supabase.co")
                    self.assertEqual(
                        frozen_cfg["supabase_publishable_key"],
                        "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                    )
                    self.assertEqual(
                        frozen_cfg["web_dashboard_url"],
                        "https://fixit-sistem-pakar-diagnosis.vercel.app",
                    )
                    self.assertEqual(frozen_cfg["config_source"], "bundled_build_config")

                    check_code = agent_main(["--check-config"])
                    self.assertEqual(check_code, 0)

                printed_check = json.loads(stdout_buf.getvalue())
                self.assertTrue(printed_check["frozen"])
                self.assertTrue(printed_check["cloud_url_valid"])
                self.assertTrue(printed_check["has_publishable_key"])
                self.assertEqual(printed_check["supabase_url"], "https://uzhgqasjjncnyqxypdvt.supabase.co")
                self.assertEqual(
                    printed_check["web_dashboard_url"],
                    "https://fixit-sistem-pakar-diagnosis.vercel.app",
                )
                # Secret/key string must not be printed by --check-config
                self.assertNotIn("sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ", stdout_buf.getvalue())

            # 5. Build generator fails early if required public config or safe key is missing/unsafe
            with tempfile.TemporaryDirectory() as bad_dir:
                os.environ["FIXIT_SUPABASE_URL"] = "http://insecure.supabase.co"
                with self.assertRaises(ValueError):
                    generate_build_config(Path(bad_dir) / "bad_url.json")

                os.environ["FIXIT_SUPABASE_URL"] = "https://uzhgqasjjncnyqxypdvt.supabase.co"
                os.environ["FIXIT_SUPABASE_PUBLISHABLE_KEY"] = "sb_secret_forbidden_key"
                with self.assertRaises(ValueError):
                    generate_build_config(Path(bad_dir) / "bad_key.json")
        finally:
            for k, val in clean_env.items():
                if val is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = val

    def test_12_zero_config_exe_startup_and_offline_resilience_without_prompts(self) -> None:
        import io
        import os
        from unittest.mock import patch

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate

        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                tmp_path = Path(tmp_dir)
                old_env = {
                    k: os.environ.get(k)
                    for k in (
                        "HOME",
                        "USERPROFILE",
                        "LOCALAPPDATA",
                        "FIXIT_SUPABASE_URL",
                        "FIXIT_SUPABASE_PUBLISHABLE_KEY",
                        "FIXIT_WEB_DASHBOARD_URL",
                        "FIXIT_WEB_URL",
                        "VITE_SUPABASE_URL",
                        "VITE_SUPABASE_PUBLISHABLE_KEY",
                    )
                }
                os.environ["HOME"] = tmp_dir
                os.environ["USERPROFILE"] = tmp_dir
                os.environ["LOCALAPPDATA"] = tmp_dir
                for k in (
                    "FIXIT_SUPABASE_URL",
                    "FIXIT_SUPABASE_PUBLISHABLE_KEY",
                    "FIXIT_WEB_DASHBOARD_URL",
                    "FIXIT_WEB_URL",
                    "VITE_SUPABASE_URL",
                    "VITE_SUPABASE_PUBLISHABLE_KEY",
                ):
                    os.environ.pop(k, None)

                try:
                    # A. Fresh zero-config startup without CLI args, env vars, or stdin prompts
                    stdout_a = io.StringIO()
                    seen_cloud_urls: list[str] = []
                    opened_urls: list[str] = []

                    def fake_reg(
                        _self: CloudSyncClient,
                        device_uuid: str,
                        device_info: dict,
                        cloud_api_url: str | None = None,
                        device_name: str | None = None,
                        telemetry_snapshot: dict | None = None,
                        issue_claim_token: bool = True,
                    ) -> dict:
                        seen_cloud_urls.append(str(cloud_api_url))
                        _self.credential_store.save(
                            {
                                "device_id": "dev-prod-1",
                                "device_uuid": device_uuid,
                                "device_token": "fxt_dev_prod_token_999",
                                "credential_version": 1,
                                "cloud_api_url": f"{cloud_api_url}/functions/v1",
                                "device_name": device_name or device_info.get("hostname") or "Windows PC",
                                "claim_status": "unclaimed",
                            }
                        )
                        return {
                            "registered": True,
                            "device_id": "dev-prod-1",
                            "device_uuid": device_uuid,
                            "device_name": "Windows PC",
                            "claim_status": "unclaimed",
                            "claim_token": "fxt_claim_prod_secret_888",
                            "credential_backend": "restricted_local_file",
                        }

                    submitted_telemetry: list[dict] = []

                    def fake_submit(
                        _self: CloudSyncClient,
                        telemetry: dict,
                        **kwargs: object,
                    ) -> dict:
                        submitted_telemetry.append({"telemetry": telemetry, "kwargs": kwargs})
                        return {
                            "report_id": "rep-prod-1",
                            "risk_level": "rendah",
                            "matched_rules": [],
                            "synced_at": "2026-12-11T10:00:00+00:00",
                        }

                    with (
                        patch("agent.credentials._win_read_generic_credential", return_value=None),
                        patch("agent.credentials._win_write_generic_credential", return_value=False),
                        patch("agent.credentials._win_delete_generic_credential", return_value=False),
                        patch("builtins.input", side_effect=AssertionError("Agent must never prompt for input")),
                        patch.object(CloudSyncClient, "register_anonymous_device", fake_reg),
                        patch.object(CloudSyncClient, "submit_telemetry", fake_submit),
                        patch.object(
                            CloudSyncClient,
                            "flush_pending",
                            return_value={"attempted": 1, "synced": 1, "failed": 0},
                        ),
                        patch("agent.main.webbrowser.open", side_effect=lambda u, new=2: opened_urls.append(u) or True),
                        patch("agent.main.run_worker_loop", return_value=0),
                        patch("sys.stdout", stdout_a),
                    ):
                        exit_a = agent_main([])
                    self.assertEqual(exit_a, 0)
                    self.assertEqual(seen_cloud_urls, ["https://uzhgqasjjncnyqxypdvt.supabase.co"])
                    self.assertEqual(len(submitted_telemetry), 1)
                    self.assertIn("cpu", submitted_telemetry[0]["telemetry"])
                    self.assertEqual(
                        opened_urls,
                        ["https://fixit-sistem-pakar-diagnosis.vercel.app/#agent?claim=fxt_claim_prod_secret_888"],
                    )
                    out_a = stdout_a.getvalue()
                    self.assertIn("[INIT] FixIt Diagnostic Agent", out_a)
                    self.assertIn("[OK] Knowledge Base loaded", out_a)
                    self.assertIn("[CONFIG] Supabase configuration loaded.", out_a)
                    self.assertIn("[CLOUD] Connecting to FixIt Cloud...", out_a)
                    self.assertIn("[OK] Cloud configuration validated.", out_a)
                    self.assertIn(
                        "[SCAN] Collecting hardware telemetry (CPU, RAM, Disk, Battery, Network, Thermal)...",
                        out_a,
                    )
                    self.assertIn("[DEVICE] Registering or authenticating device...", out_a)
                    self.assertIn("[OK] Device authenticated.", out_a)
                    self.assertIn(
                        "[SYNC] Uploading telemetry to FixIt Cloud Edge Engine (TypeScript Forward Chaining)...",
                        out_a,
                    )
                    self.assertIn(
                        "[OK] Cloud diagnosis completed (Edge TypeScript) -> 0 rule(s) matched (risk: rendah).",
                        out_a,
                    )
                    self.assertNotIn("[FALLBACK]", out_a)
                    self.assertNotIn("fxt_dev_prod_token_999", out_a)
                    self.assertNotIn("fxt_claim_prod_secret_888", out_a)

                    # B. Restart with existing credentials when Supabase is unreachable/offline:
                    # Must run local diagnosis, save to SQLite queue, and NOT crash on offline heartbeat/poll.
                    store_b = LocalDiagnosisStore(tmp_path / "offline_restart.db")
                    creds_b = AgentCredentialStore(storage_path=tmp_path / "creds_b.json", use_windows_keyring=False)
                    creds_b.save(
                        {
                            "device_id": "dev-prod-1",
                            "device_token": "fxt_dev_prod_token_999",
                            "cloud_api_url": "https://uzhgqasjjncnyqxypdvt.supabase.co/functions/v1",
                            "device_name": "Windows PC",
                        }
                    )

                    def always_offline_transport(
                        _url: str,
                        _method: str,
                        _headers: dict[str, str],
                        _body: dict | None,
                        _timeout: float,
                    ) -> tuple[int, dict]:
                        raise ConnectionError("No internet")

                    offline_client = CloudSyncClient(
                        store=store_b,
                        credential_store=creds_b,
                        transport=always_offline_transport,
                    )
                    try:
                        collector = HardwareCollector(min_interval_seconds=0.1)
                        snap = self._sample_telemetry()
                        diag = run_local_diagnosis(snap, device_id="dev-prod-1", consent_granted=True)
                        store_b.save_diagnosis(diag)

                        with patch("agent.main.compute_poll_backoff", return_value=0.01):
                            exit_b = run_worker_loop(
                                collector=collector,
                                local_store=store_b,
                                sync_client=offline_client,
                                device_info=extract_safe_device_info(snap),
                                poll_interval_seconds=2.0,
                                heartbeat_interval_seconds=20.0,
                                stop_event=threading.Event(),
                                logger=logging.getLogger("test.offline.restart"),
                                max_iterations=1,
                                initial_telemetry=snap,
                                no_browser=True,
                            )
                        self.assertEqual(exit_b, 0)
                        self.assertGreaterEqual(store_b.get_sync_summary()["unsynced_total"], 1)
                        self.assertIsNotNone(creds_b.load())
                    finally:
                        offline_client.close()
                finally:
                    for key, val in old_env.items():
                        if val is None:
                            os.environ.pop(key, None)
                        else:
                            os.environ[key] = val
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate

    def test_13_registration_error_classification_redaction_and_missing_publishable_key(self) -> None:
        import io
        import os
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            store = LocalDiagnosisStore(tmp_path / "err_cls.db")
            creds = AgentCredentialStore(storage_path=tmp_path / "creds.json", use_windows_keyring=False)
            device_info = extract_safe_device_info(self._sample_telemetry())
            dev_uuid = "22222222-3333-4444-8555-666666666666"

            # 1. Missing or unsafe publishable key must fail loudly during registration and startup config validation
            no_key_client = CloudSyncClient(
                store=store,
                credential_store=creds,
                transport=lambda *_args: (201, {}),
                supabase_publishable_key="",
            )
            self.addCleanup(no_key_client.close)
            with self.assertRaises(CloudConfigurationError):
                no_key_client.register_anonymous_device(
                    device_uuid=dev_uuid,
                    device_info=device_info,
                    cloud_api_url="https://uzhgqasjjncnyqxypdvt.supabase.co",
                )

            stderr_missing_key = io.StringIO()
            stdout_missing_key = io.StringIO()
            with (
                patch.dict(
                    os.environ,
                    {
                        "HOME": tmp_dir,
                        "USERPROFILE": tmp_dir,
                        "LOCALAPPDATA": tmp_dir,
                    },
                    clear=False,
                ),
                patch("agent.credentials._win_read_generic_credential", return_value=None),
                patch("agent.credentials._win_write_generic_credential", return_value=False),
                patch("agent.credentials._win_delete_generic_credential", return_value=False),
                patch("agent.config.load_bundled_build_config", return_value={}),
                patch("agent.config.load_embedded_public_config", return_value={}),
                patch("agent.config.load_dev_dotenv_config", return_value={}),
                patch("sys.stdout", stdout_missing_key),
                patch("sys.stderr", stderr_missing_key),
            ):
                os.environ.pop("FIXIT_SUPABASE_PUBLISHABLE_KEY", None)
                os.environ.pop("VITE_SUPABASE_PUBLISHABLE_KEY", None)
                os.environ.pop("FIXIT_SUPABASE_ANON_KEY", None)
                os.environ.pop("VITE_SUPABASE_ANON_KEY", None)
                missing_key_exit = agent_main(
                    ["--no-pause", "--cloud-url", "https://uzhgqasjjncnyqxypdvt.supabase.co"]
                )
            self.assertEqual(missing_key_exit, 1)
            self.assertNotIn("[OK] Cloud configuration validated.", stdout_missing_key.getvalue())
            self.assertIn("Konfigurasi cloud tidak valid", stderr_missing_key.getvalue())

            # 2. Specific HTTP, Network, DB/RLS, Schema, and Conflict errors
            scenarios: list[tuple[str, object, type[Exception], str, int | None, str | None]] = [
                (
                    "invalid_key_401",
                    (
                        401,
                        {
                            "code": "UNAUTHORIZED_INVALID_API_KEY",
                            "message": "Invalid API key sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                        },
                    ),
                    CloudAuthenticationError,
                    "authentication",
                    401,
                    "UNAUTHORIZED_INVALID_API_KEY",
                ),
                (
                    "forbidden_403",
                    (403, {"detail": "Origin tidak diizinkan mengakses endpoint ini."}),
                    CloudAuthenticationError,
                    "authentication",
                    403,
                    None,
                ),
                (
                    "missing_edge_function_404",
                    (404, {"code": "NOT_FOUND", "message": "Requested function was not found"}),
                    CloudEdgeFunctionError,
                    "edge_function_execution",
                    404,
                    "NOT_FOUND",
                ),
                (
                    "edge_500",
                    (500, {"detail": "Konfigurasi server registrasi perangkat belum lengkap."}),
                    CloudEdgeFunctionError,
                    "edge_function_execution",
                    500,
                    None,
                ),
                (
                    "db_rls_pgrst",
                    (
                        404,
                        {
                            "code": "PGRST205",
                            "message": "Could not find the table 'public.device_credentials' in the schema cache",
                        },
                    ),
                    CloudDatabaseError,
                    "database_access",
                    404,
                    "PGRST205",
                ),
                (
                    "db_insert_stage",
                    (
                        500,
                        {
                            "detail": "Gagal mendaftarkan perangkat baru di basis data cloud.",
                            "code": "DB_DEVICE_INSERT_FAILED",
                            "pg_code": "23502",
                            "stage": "database",
                        },
                    ),
                    CloudDatabaseError,
                    "database_access",
                    500,
                    "DB_DEVICE_INSERT_FAILED",
                ),
                (
                    "duplicate_409",
                    (409, {"detail": "Perangkat dengan UUID ini sudah terdaftar dan aktif."}),
                    DeviceConflictError,
                    "device_registration",
                    409,
                    None,
                ),
                (
                    "timeout_error",
                    TimeoutError("Read timed out"),
                    CloudNetworkError,
                    "network_connection",
                    None,
                    None,
                ),
                (
                    "invalid_schema_201",
                    (201, {"device_id": "", "device_token": "fxt_dev_should_not_leak"}),
                    CloudResponseSchemaError,
                    "response_validation",
                    201,
                    None,
                ),
            ]

            for label, outcome, exc_cls, expected_stage, expected_status, expected_code in scenarios:
                with self.subTest(scenario=label):
                    captured_headers: list[dict[str, str]] = []

                    def scenario_transport(
                        _url: str,
                        _method: str,
                        headers: dict[str, str],
                        _body: dict | None,
                        _timeout: float,
                        _outcome: object = outcome,
                        _captured: list[dict[str, str]] = captured_headers,
                    ) -> tuple[int, dict]:
                        _captured.append(dict(headers))
                        if isinstance(_outcome, BaseException):
                            raise _outcome
                        return _outcome  # type: ignore[return-value]

                    client = CloudSyncClient(
                        store=store,
                        credential_store=creds,
                        transport=scenario_transport,
                        supabase_publishable_key="sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                    )
                    try:
                        with self.assertRaises(exc_cls) as ctx:
                            client.register_anonymous_device(
                                device_uuid=dev_uuid,
                                device_info=device_info,
                                cloud_api_url="https://uzhgqasjjncnyqxypdvt.supabase.co",
                            )
                        self.assertEqual(
                            captured_headers[0].get("apikey"),
                            "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                        )
                        exc = ctx.exception
                        self.assertEqual(getattr(exc, "stage", None), expected_stage)
                        self.assertEqual(getattr(exc, "http_status", None), expected_status)
                        self.assertEqual(getattr(exc, "supabase_error_code", None), expected_code)
                        formatted = format_cloud_exception(exc)
                        self.assertNotIn("sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ", formatted)
                        self.assertNotIn("fxt_dev_should_not_leak", formatted)
                    finally:
                        client.close()

            # Redaction helper checks
            safe_body = redact_response_body(
                {
                    "device_token": "fxt_dev_secret_123",
                    "claim_token": "fxt_claim_secret_456",
                    "authorization": "Bearer eyJhbGci.123.abc",
                    "apikey": "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                    "password": "my-secret-password",
                    "code": "NOT_FOUND",
                }
            )
            self.assertIn("NOT_FOUND", safe_body)
            for forbidden in (
                "fxt_dev_secret_123",
                "fxt_claim_secret_456",
                "eyJhbGci",
                "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                "my-secret-password",
            ):
                self.assertNotIn(forbidden, safe_body)

    def test_14_startup_registration_failure_reports_specific_cause_without_generic_runtime_error(self) -> None:
        import io
        import os
        from unittest.mock import patch

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate

        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                stderr_buf = io.StringIO()
                stdout_buf = io.StringIO()

                def missing_fn_transport(
                    _self: CloudSyncClient,
                    url: str,
                    method: str,
                    headers: dict[str, str],
                    body: dict | None,
                    *,
                    operation: str,
                    timeout: float | None = None,
                ) -> tuple[int, dict, dict[str, str]]:
                    self.assertIn("agent-register-anonymous-device", url)
                    self.assertEqual(method, "POST")
                    self.assertIn("apikey", headers)
                    return (
                        404,
                        {"code": "NOT_FOUND", "message": "Requested function was not found"},
                        {"sb-error-code": "NOT_FOUND"},
                    )

                with (
                    patch.dict(
                        os.environ,
                        {"HOME": tmp_dir, "USERPROFILE": tmp_dir, "LOCALAPPDATA": tmp_dir},
                        clear=False,
                    ),
                    patch("agent.credentials._win_read_generic_credential", return_value=None),
                    patch("agent.credentials._win_write_generic_credential", return_value=False),
                    patch("agent.credentials._win_delete_generic_credential", return_value=False),
                    patch.object(CloudSyncClient, "_request_with_meta", missing_fn_transport),
                    patch("agent.main.run_worker_loop", return_value=0),
                    patch("sys.stdout", stdout_buf),
                    patch("sys.stderr", stderr_buf),
                ):
                    code = agent_main(["--no-pause", "--no-browser"])

                self.assertEqual(code, 0)
                stderr_text = stderr_buf.getvalue()
                self.assertNotIn("(RuntimeError)", stderr_text)
                self.assertIn("CloudEdgeFunctionError", stderr_text)
                self.assertIn("stage=edge_function_execution", stderr_text)
                self.assertIn("http=404", stderr_text)
                self.assertIn("code=NOT_FOUND", stderr_text)
                self.assertIn("/functions/v1/agent-register-anonymous-device", stderr_text)
                self.assertNotIn("sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ", stderr_text)

                store = LocalDiagnosisStore(
                    Path(tmp_dir) / "FixItDiagnosticAgent" / "agent_sync.db"
                    if os.name == "nt"
                    else Path(tmp_dir) / ".fixit-agent" / "agent_sync.db"
                )
                self.assertEqual(store.get_sync_summary()["unsynced_total"], 1)

                log_file = (
                    Path(tmp_dir) / "FixItDiagnosticAgent" / "agent.log"
                    if os.name == "nt"
                    else Path(tmp_dir) / ".fixit-agent" / "agent.log"
                )
                log_text = log_file.read_text(encoding="utf-8")
                self.assertIn("NOT_FOUND", log_text)
                self.assertNotIn("sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ", log_text)
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate

    def test_15_registration_retry_recovery_no_duplicates_and_no_reupload_after_sync(self) -> None:
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            store = LocalDiagnosisStore(tmp_path / "retry_recovery.db")
            creds = AgentCredentialStore(storage_path=tmp_path / "creds.json", use_windows_keyring=False)
            snap = self._sample_telemetry()
            diag = run_local_diagnosis(snap, consent_granted=True)
            store.save_diagnosis(diag)

            counters = {"reg": 0, "submit": 0}
            seen_apikeys: list[str] = []

            def recovery_transport(
                url: str,
                _method: str,
                headers: dict[str, str],
                _body: dict | None,
                _timeout: float,
            ) -> tuple[int, dict]:
                endpoint = url.rsplit("/", 1)[-1]
                seen_apikeys.append(headers.get("apikey", ""))
                if endpoint == "agent-register-anonymous-device":
                    counters["reg"] += 1
                    if counters["reg"] == 1:
                        return 500, {"detail": "Temporary upstream error"}
                    return 201, {
                        "device_id": "dev-recover-1",
                        "device_token": "fxt_dev_recover_token_1",
                        "credential_version": 1,
                        "claim_status": "unclaimed",
                        "device_name": "Recovered PC",
                    }
                if endpoint == "agent-heartbeat":
                    return 200, {"ok": True, "claim_status": "unclaimed"}
                if endpoint == "agent-submit-result":
                    counters["submit"] += 1
                    return 201, {"synced": True, "synced_at": "2026-12-11T10:00:00+00:00"}
                if endpoint == "agent-poll-jobs":
                    return 200, {"job": None, "poll_interval_seconds": 2.0}
                if endpoint == "agent-disconnect":
                    return 200, {"disconnected": True, "revoked": False}
                return 404, {"detail": "Unknown"}

            client = CloudSyncClient(
                store=store,
                credential_store=creds,
                transport=recovery_transport,
                supabase_publishable_key="sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
            )
            self.addCleanup(client.close)

            with patch("agent.main.compute_poll_backoff", return_value=0.01):
                code = run_worker_loop(
                    collector=HardwareCollector(min_interval_seconds=0.1),
                    local_store=store,
                    sync_client=client,
                    device_info=extract_safe_device_info(snap),
                    poll_interval_seconds=2.0,
                    heartbeat_interval_seconds=20.0,
                    stop_event=threading.Event(),
                    logger=logging.getLogger("test.agent.recovery"),
                    max_iterations=3,
                    initial_telemetry=snap,
                    no_browser=True,
                    pending_device_uuid="33333333-4444-4555-8666-777777777777",
                    pending_cloud_url="https://uzhgqasjjncnyqxypdvt.supabase.co",
                    device_name="Recovered PC",
                )

            self.assertEqual(code, 0)
            self.assertEqual(counters["reg"], 2)
            self.assertEqual(counters["submit"], 1)
            self.assertEqual(store.get_sync_summary()["synced"], 1)
            self.assertEqual(store.get_sync_summary()["unsynced_total"], 0)
            self.assertTrue(all(k == "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ" for k in seen_apikeys))

            # Subsequent flush must NOT re-upload already synced diagnoses
            extra_flush = client.flush_pending(limit=10, force_retry_failed=True)
            self.assertEqual(extra_flush["attempted"], 0)
            self.assertEqual(counters["submit"], 1)

    def test_16_claim_uri_and_token_validation_strictness(self) -> None:
        valid_token = "fxt_claim_AbCdEfGh1234567890_xyz"
        self.assertEqual(validate_claim_token(f"  {valid_token}  "), valid_token)
        self.assertEqual(
            parse_claim_uri(f"fixit://claim?token={valid_token}"),
            valid_token,
        )
        self.assertEqual(
            parse_claim_uri(f"FIXIT://CLAIM/?token={valid_token}"),
            valid_token,
        )

        invalid_uris = [
            "",
            "https://fixit-sistem-pakar-diagnosis.vercel.app/?token=fxt_claim_AbCdEfGh1234567890",
            "fixit://otherhost?token=fxt_claim_AbCdEfGh1234567890",
            "fixit://claim/extra?token=fxt_claim_AbCdEfGh1234567890",
            "fixit://claim",
            f"fixit://claim?token={valid_token}&token={valid_token}",
            "fixit://claim?token=invalid_prefix_1234567890",
            "fixit://claim?token=fxt_claim_short",
            "fixit://claim?token=fxt_claim_bad;rm%20-rf",
        ]
        for bad_uri in invalid_uris:
            with self.subTest(bad_uri=bad_uri):
                with self.assertRaises(ValueError):
                    parse_claim_uri(bad_uri)

    def test_17_option_a_claim_uri_cli_submits_telemetry_and_recovers_offline_queue(self) -> None:
        import io
        import os
        from unittest.mock import patch

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate

        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                calls: list[tuple[str, str, dict | None, dict[str, str]]] = []
                mode = {"offline_telemetry": False}

                def option_a_transport(
                    _self: CloudSyncClient,
                    url: str,
                    method: str,
                    headers: dict[str, str],
                    body: dict | None,
                    *,
                    operation: str,
                    timeout: float | None = None,
                ) -> tuple[int, dict, dict[str, str]]:
                    endpoint = url.rsplit("/", 1)[-1]
                    calls.append((endpoint, method, body, dict(headers)))
                    if endpoint == "claim-device":
                        return (
                            200,
                            {
                                "success": True,
                                "data": {
                                    "mode": "agent_claimed",
                                    "device_id": "dev-opt-a-1",
                                    "device_token": "fxt_dev_opt_a_secret_999",
                                    "credential_version": 1,
                                    "device_name": "Workstation Option A",
                                    "claim_status": "guest_claimed",
                                    "scan_session_id": "scan-opt-a-1",
                                    "scan_job": {
                                        "id": "scan-opt-a-1",
                                        "category_id": "performa",
                                        "requested_symptoms": ["G01"],
                                    },
                                },
                            },
                            {},
                        )
                    if endpoint == "agent-update-job":
                        return 200, {"updated": True}, {}
                    if endpoint == "submit-telemetry":
                        if mode["offline_telemetry"]:
                            raise CloudNetworkError(
                                "Timeout",
                                operation=operation,
                                endpoint="/functions/v1/submit-telemetry",
                            )
                        return (
                            201,
                            {
                                "success": True,
                                "data": {
                                    "report_id": "diag-opt-a-1",
                                    "scan_session_id": (body or {}).get("scan_session_id"),
                                    "risk_level": "tinggi",
                                    "matched_rules": [{"rule_id": "R13"}],
                                    "synced_at": "2026-12-11T09:00:00+00:00",
                                },
                            },
                            {},
                        )
                    return 404, {"success": False, "error": {"code": "NOT_FOUND", "message": "Not found"}}, {}

                stdout_buf = io.StringIO()
                stderr_buf = io.StringIO()
                claim_token = "fxt_claim_web_valid_token_987654321"

                with (
                    patch.dict(
                        os.environ,
                        {"HOME": tmp_dir, "USERPROFILE": tmp_dir, "LOCALAPPDATA": tmp_dir},
                        clear=False,
                    ),
                    patch("agent.credentials._win_read_generic_credential", return_value=None),
                    patch("agent.credentials._win_write_generic_credential", return_value=False),
                    patch("agent.credentials._win_delete_generic_credential", return_value=False),
                    patch.object(CloudSyncClient, "_request_with_meta", option_a_transport),
                    patch("sys.stdout", stdout_buf),
                    patch("sys.stderr", stderr_buf),
                ):
                    exit_ok = agent_main(["--no-pause", "--claim-uri", f"fixit://claim?token={claim_token}"])

                self.assertEqual(exit_ok, 0)
                out_text = stdout_buf.getvalue()
                self.assertNotIn("fxt_dev_opt_a_secret_999", out_text)
                self.assertIn('"claimed": true', out_text)
                self.assertIn('"report_id": "diag-opt-a-1"', out_text)
                self.assertIn('"risk_level": "tinggi"', out_text)
                self.assertIn('"queued_offline": false', out_text)

                endpoints_called = [c[0] for c in calls]
                self.assertEqual(
                    endpoints_called,
                    ["claim-device", "agent-update-job", "agent-update-job", "submit-telemetry"],
                )
                self.assertEqual(calls[1][2]["status"], "collecting")
                self.assertEqual(calls[2][2]["status"], "uploading")
                submit_body = calls[3][2]
                assert submit_body is not None
                self.assertEqual(submit_body["schema_version"], "1.0")
                self.assertEqual(submit_body["scan_session_id"], "scan-opt-a-1")
                self.assertEqual(submit_body["user_symptoms"], ["G01"])
                self.assertIn("X-Idempotency-Key", calls[3][3])

                # Offline queue + flush_pending recovery for telemetry_scan records
                mode["offline_telemetry"] = True
                calls.clear()
                stdout_off = io.StringIO()
                stderr_off = io.StringIO()
                with (
                    patch.dict(
                        os.environ,
                        {"HOME": tmp_dir, "USERPROFILE": tmp_dir, "LOCALAPPDATA": tmp_dir},
                        clear=False,
                    ),
                    patch("agent.credentials._win_read_generic_credential", return_value=None),
                    patch("agent.credentials._win_write_generic_credential", return_value=False),
                    patch("agent.credentials._win_delete_generic_credential", return_value=False),
                    patch.object(CloudSyncClient, "_request_with_meta", option_a_transport),
                    patch("sys.stdout", stdout_off),
                    patch("sys.stderr", stderr_off),
                ):
                    exit_offline = agent_main(["--no-pause", "--claim", claim_token])

                self.assertEqual(exit_offline, 0)
                self.assertIn('"queued_offline": true', stdout_off.getvalue())

                data_dir = (
                    Path(tmp_dir) / "FixItDiagnosticAgent"
                    if os.name == "nt"
                    else Path(tmp_dir) / ".fixit-agent"
                )
                store = LocalDiagnosisStore(data_dir / "agent_sync.db")
                creds = AgentCredentialStore(
                    storage_path=data_dir / "credentials.json",
                    use_windows_keyring=False,
                )
                self.assertEqual(store.get_sync_summary()["unsynced_total"], 1)

                mode["offline_telemetry"] = False
                retry_client = CloudSyncClient(
                    store=store,
                    credential_store=creds,
                    supabase_publishable_key="sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                )
                self.addCleanup(retry_client.close)
                with patch.object(CloudSyncClient, "_request_with_meta", option_a_transport):
                    flush_res = retry_client.flush_pending(limit=10, force_retry_failed=True)
                self.assertEqual(flush_res["synced"], 1)
                self.assertEqual(store.get_sync_summary()["unsynced_total"], 0)
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate

    def test_18_execute_claimed_job_option_a_lifecycle_and_option_a_error_envelope(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            store = LocalDiagnosisStore(tmp_path / "opt_a_job.db")
            creds = AgentCredentialStore(storage_path=tmp_path / "creds.json", use_windows_keyring=False)
            creds.save(
                {
                    "device_id": "dev-job-a",
                    "device_uuid": "44444444-5555-4666-8777-888888888888",
                    "device_token": "fxt_dev_job_token_123",
                    "credential_version": 1,
                    "cloud_api_url": "https://demo.supabase.co/functions/v1",
                    "device_name": "Job Option A PC",
                }
            )
            statuses: list[str] = []
            submitted_payloads: list[dict] = []

            def job_transport(
                url: str,
                _method: str,
                _headers: dict[str, str],
                body: dict | None,
                _timeout: float,
            ) -> tuple[int, dict]:
                endpoint = url.rsplit("/", 1)[-1]
                if endpoint == "agent-update-job":
                    statuses.append(str((body or {}).get("status")))
                    return 200, {"updated": True},
                if endpoint == "submit-telemetry":
                    submitted_payloads.append(dict(body or {}))
                    return 201, {
                        "success": True,
                        "data": {
                            "report_id": "rep-job-1",
                            "risk_level": "sedang",
                            "matched_rules": [{"rule_id": "R19"}],
                            "synced_at": "2026-12-11T09:05:00+00:00",
                        },
                    }
                return 422, {
                    "success": False,
                    "error": {
                        "code": "INVALID_TELEMETRY",
                        "message": "Bagian telemetri cpu tidak valid.",
                    },
                }

            client = CloudSyncClient(
                store=store,
                credential_store=creds,
                transport=job_transport,
                supabase_publishable_key="sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
            )
            self.addCleanup(client.close)

            collector = HardwareCollector(min_interval_seconds=0.1)
            ok = execute_claimed_job(
                {"id": "scan-job-99", "category_id": "jaringan", "requested_symptoms": ["G14"]},
                collector=collector,
                local_store=store,
                sync_client=client,
                device_id="dev-job-a",
                logger=logging.getLogger("test.opt_a.job"),
            )
            self.assertTrue(ok)
            self.assertEqual(statuses, ["collecting", "uploading"])
            self.assertEqual(len(submitted_payloads), 1)
            self.assertEqual(submitted_payloads[0]["scan_session_id"], "scan-job-99")
            self.assertEqual(store.get_sync_summary()["synced"], 1)

    def test_19_reproduce_supabase_gateway_404_correlation_duration_and_debug_trace(self) -> None:
        from unittest.mock import patch

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                tmp_path = Path(tmp_dir)
                captured_headers: list[dict[str, str]] = []
                stdout_buf = io.StringIO()
                stderr_buf = io.StringIO()

                def gateway_404_request_with_meta(
                    _self: CloudSyncClient,
                    _url: str,
                    _method: str,
                    headers: dict[str, str],
                    _body: dict | None = None,
                    *,
                    operation: str = "http_request",
                ) -> tuple[int, dict, dict[str, str]]:
                    captured_headers.append(dict(headers))
                    return (
                        404,
                        {"code": "NOT_FOUND", "message": "Requested function was not found"},
                        {
                            "sb-error-code": "NOT_FOUND",
                            "sb-request-id": "sb-req-demo-123",
                            "x-correlation-id": headers.get("X-Correlation-Id", ""),
                            "x-duration-ms": "115.3",
                        },
                    )

                with (
                    patch.dict(
                        os.environ,
                        {"HOME": tmp_dir, "USERPROFILE": tmp_dir, "LOCALAPPDATA": tmp_dir},
                        clear=False,
                    ),
                    patch("agent.credentials._win_read_generic_credential", return_value=None),
                    patch("agent.credentials._win_write_generic_credential", return_value=False),
                    patch("agent.credentials._win_delete_generic_credential", return_value=False),
                    patch.object(CloudSyncClient, "_request_with_meta", gateway_404_request_with_meta),
                    patch("agent.main.run_worker_loop", return_value=0),
                    patch("sys.stdout", stdout_buf),
                    patch("sys.stderr", stderr_buf),
                ):
                    code = agent_main(["--no-pause", "--no-browser", "--debug"])

                self.assertEqual(code, 0)
                self.assertGreaterEqual(len(captured_headers), 1)
                self.assertTrue(captured_headers[0].get("X-Correlation-Id", "").startswith("agt_"))

                err_text = stderr_buf.getvalue()
                out_text = stdout_buf.getvalue()
                log_file = (
                    tmp_path / "FixItDiagnosticAgent" / "agent.log"
                    if os.name == "nt"
                    else tmp_path / ".fixit-agent" / "agent.log"
                )
                self.assertTrue(log_file.exists())
                log_text = log_file.read_text(encoding="utf-8")

                combined = f"{err_text}\n{log_text}"
                self.assertIn("CloudEdgeFunctionError", combined)
                self.assertIn("NOT_FOUND", combined)
                self.assertIn("corr=agt_", combined)
                self.assertIn("sb_req=sb-req-demo-123", combined)
                self.assertIn("duration_ms=", combined)
                self.assertIn("Sanitized exception traceback:", combined)
                self.assertIn("[FALLBACK]", out_text)
                self.assertIn("[OFFLINE-FALLBACK]", out_text)

                for sensitive in (
                    "sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                    "Bearer ",
                    "fxt_dev_",
                ):
                    self.assertNotIn(sensitive, out_text)
                    self.assertNotIn(sensitive, err_text)
                    self.assertNotIn(sensitive, log_text)

                data_dir = (
                    tmp_path / "FixItDiagnosticAgent"
                    if os.name == "nt"
                    else tmp_path / ".fixit-agent"
                )
                store = LocalDiagnosisStore(data_dir / "agent_sync.db")
                summary = store.get_sync_summary()
                self.assertEqual(summary["unsynced_total"], 1)
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate

    def test_20_option_a_startup_fallback_on_404_submit_telemetry_retry_and_probe_cloud(self) -> None:
        from unittest.mock import patch

        agent_logger = logging.getLogger("fixit.agent")
        prev_handlers = list(agent_logger.handlers)
        prev_level = agent_logger.level
        prev_propagate = agent_logger.propagate
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                tmp_path = Path(tmp_dir)
                state = {"submit_deployed": False}
                stdout_fail = io.StringIO()
                stderr_fail = io.StringIO()

                def staged_request_with_meta(
                    _self: CloudSyncClient,
                    url: str,
                    _method: str,
                    headers: dict[str, str],
                    body: dict | None = None,
                    *,
                    operation: str = "http_request",
                ) -> tuple[int, dict, dict[str, str]]:
                    endpoint = url.rsplit("/", 1)[-1]
                    corr_id = headers.get("X-Correlation-Id", "agt_test")
                    if endpoint == "agent-register-anonymous-device":
                        return (
                            201,
                            {
                                "device_id": "dev-retry-1",
                                "device_name": "Retry PC",
                                "device_token": "fxt_dev_retry_secret_777",
                                "credential_version": 1,
                                "claim_status": "unclaimed",
                            },
                            {"x-correlation-id": corr_id, "x-duration-ms": "21.0"},
                        )
                    if endpoint == "submit-telemetry":
                        if not state["submit_deployed"]:
                            return (
                                404,
                                {"code": "NOT_FOUND", "message": "Requested function was not found"},
                                {
                                    "sb-error-code": "NOT_FOUND",
                                    "sb-request-id": "sb-req-sub-404",
                                    "x-correlation-id": corr_id,
                                    "x-duration-ms": "44.2",
                                },
                            )
                        return (
                            201,
                            {
                                "success": True,
                                "data": {
                                    "report_id": "rep-recovered-1",
                                    "risk_level": "rendah",
                                    "matched_rules": [],
                                    "synced_at": "2026-12-11T10:15:00+00:00",
                                },
                            },
                            {"x-correlation-id": corr_id, "x-duration-ms": "33.5"},
                        )
                    return (
                        404,
                        {"code": "NOT_FOUND", "message": "Requested function was not found"},
                        {"sb-error-code": "NOT_FOUND", "x-correlation-id": corr_id, "x-duration-ms": "15.0"},
                    )

                with (
                    patch.dict(
                        os.environ,
                        {"HOME": tmp_dir, "USERPROFILE": tmp_dir, "LOCALAPPDATA": tmp_dir},
                        clear=False,
                    ),
                    patch("agent.credentials._win_read_generic_credential", return_value=None),
                    patch("agent.credentials._win_write_generic_credential", return_value=False),
                    patch("agent.credentials._win_delete_generic_credential", return_value=False),
                    patch.object(CloudSyncClient, "_request_with_meta", staged_request_with_meta),
                    patch("agent.main.run_worker_loop", return_value=0),
                    patch("sys.stdout", stdout_fail),
                    patch("sys.stderr", stderr_fail),
                ):
                    code_fail = agent_main(["--no-pause", "--no-browser"])

                self.assertEqual(code_fail, 0)
                out_fail = stdout_fail.getvalue()
                err_fail = stderr_fail.getvalue()
                self.assertIn("[OK] Device authenticated.", out_fail)
                self.assertIn("CloudEdgeFunctionError", err_fail)
                self.assertIn("sb_req=sb-req-sub-404", err_fail)
                self.assertIn("[FALLBACK]", out_fail)
                self.assertIn("[OFFLINE-FALLBACK]", out_fail)

                data_dir = (
                    tmp_path / "FixItDiagnosticAgent"
                    if os.name == "nt"
                    else tmp_path / ".fixit-agent"
                )
                store = LocalDiagnosisStore(data_dir / "agent_sync.db")
                creds = AgentCredentialStore(storage_path=data_dir / "credentials.json", use_windows_keyring=False)
                self.assertEqual(store.get_sync_summary()["unsynced_total"], 1)

                state["submit_deployed"] = True
                retry_client = CloudSyncClient(
                    store=store,
                    credential_store=creds,
                    supabase_publishable_key="sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
                )
                self.addCleanup(retry_client.close)
                with patch.object(CloudSyncClient, "_request_with_meta", staged_request_with_meta):
                    flush_res = retry_client.flush_pending(limit=10, force_retry_failed=True)
                self.assertEqual(flush_res["synced"], 1)
                self.assertEqual(store.get_sync_summary()["unsynced_total"], 0)

                probe_404_out = io.StringIO()
                with (
                    patch(
                        "agent.main.probe_cloud_connectivity",
                        return_value={
                            "supabase_url": "https://uzhgqasjjncnyqxypdvt.supabase.co",
                            "dns_ok": True,
                            "tls_ok": True,
                            "overall_ready": False,
                            "endpoints": {"submit-telemetry": {"http_status": 404, "deployed": False}},
                        },
                    ),
                    patch("sys.stdout", probe_404_out),
                ):
                    code_probe_fail = agent_main(["--probe-cloud"])
                self.assertEqual(code_probe_fail, 1)
                self.assertIn('"overall_ready": false', probe_404_out.getvalue())

                probe_ok_out = io.StringIO()
                with (
                    patch(
                        "agent.main.probe_cloud_connectivity",
                        return_value={
                            "supabase_url": "https://uzhgqasjjncnyqxypdvt.supabase.co",
                            "dns_ok": True,
                            "tls_ok": True,
                            "overall_ready": True,
                            "endpoints": {"submit-telemetry": {"http_status": 204, "deployed": True}},
                        },
                    ),
                    patch("sys.stdout", probe_ok_out),
                ):
                    code_probe_ok = agent_main(["--probe-cloud"])
                self.assertEqual(code_probe_ok, 0)
                self.assertIn('"overall_ready": true', probe_ok_out.getvalue())
        finally:
            for handler in list(agent_logger.handlers):
                handler.close()
                agent_logger.removeHandler(handler)
            for handler in prev_handlers:
                agent_logger.addHandler(handler)
            agent_logger.setLevel(prev_level)
            agent_logger.propagate = prev_propagate




if __name__ == "__main__":
    unittest.main(verbosity=2)
