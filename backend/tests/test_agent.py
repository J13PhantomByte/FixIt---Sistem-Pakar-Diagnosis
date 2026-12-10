"""Pengujian menyeluruh untuk FixIt Diagnostic Agent, server lokal, dan diagnosis telemetri."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from agent.collectors.base import classify_threshold
from agent.collectors.collector import HardwareCollector
from agent.diagnosis_engine import run_local_diagnosis
from agent.local_server import AgentHttpServer
from agent.local_store import LocalDiagnosisStore
from agent.security import PairingSessionManager
from agent.sync_client import normalize_edge_functions_base_url, validate_cloud_base_url
from backend.app.engine.telemetry_mapper import (
    diagnose_from_telemetry,
    validate_telemetry_payload_stdlib,
)


def _http_request(
    url: str,
    method: str = "GET",
    body: dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = dict(headers or {})
    if body is not None:
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


class TestDiagnosticAgentAndTelemetry(unittest.TestCase):
    def test_01_hardware_collector_reads_real_system_without_fake_sensors(self) -> None:
        collector = HardwareCollector(min_interval_seconds=0.1)
        snap = collector.collect(force_refresh=True).to_dict()

        self.assertIn("collected_at", snap)
        self.assertIn("agent_version", snap)
        self.assertGreater(snap["ram"]["total_gb"], 0.0)
        self.assertGreater(snap["storage"]["total_gb"], 0.0)
        self.assertTrue(snap["system"]["os_name"])
        self.assertTrue(snap["system"]["architecture"])

        # Jika sensor tidak tersedia di OS/VM, status harus unsupported & nilai None (tidak dipalsukan)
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

    def test_03_agent_http_server_pairing_stream_and_security(self) -> None:
        collector = HardwareCollector(min_interval_seconds=0.1)
        sessions = PairingSessionManager(initial_pairing_code="FIX999")
        server = AgentHttpServer(("127.0.0.1", 0), collector, sessions)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{port}"

        try:
            # 1. Health check publik tanpa token
            code, health = _http_request(f"{base}/api/v1/health")
            self.assertEqual(code, 200)
            self.assertEqual(health["status"], "ready")
            self.assertTrue(health["requires_pairing"])
            self.assertTrue(health["read_only"])
            self.assertFalse(health["paired"])

            # 2. Akses telemetri tanpa token ditolak 401
            code, _ = _http_request(f"{base}/api/v1/telemetry")
            self.assertEqual(code, 401)

            # 3. Origin tidak diizinkan ditolak 403 saat POST
            code, _ = _http_request(
                f"{base}/api/v1/pair",
                method="POST",
                body={"pairing_code": "FIX999", "consent_granted": True},
                headers={"Origin": "https://evil-site.example"},
            )
            self.assertEqual(code, 403)

            # 4. Pairing tanpa consent ditolak 400
            code, _ = _http_request(
                f"{base}/api/v1/pair",
                method="POST",
                body={"pairing_code": "FIX999", "consent_granted": False},
                headers={"Origin": "http://127.0.0.1:3000"},
            )
            self.assertEqual(code, 400)

            # 5. Pairing kode salah ditolak 403 dan 5x salah memicu rate limit 429
            for _ in range(5):
                code, _ = _http_request(
                    f"{base}/api/v1/pair",
                    method="POST",
                    body={"pairing_code": "WRONG1", "consent_granted": True},
                    headers={"Origin": "http://127.0.0.1:3000"},
                )
                self.assertEqual(code, 403)

            code, _ = _http_request(
                f"{base}/api/v1/pair",
                method="POST",
                body={"pairing_code": "FIX999", "consent_granted": True},
                headers={"Origin": "http://127.0.0.1:3000"},
            )
            self.assertEqual(code, 429)

            # Uji pairing sukses pada manager baru
            sessions_ok = PairingSessionManager(initial_pairing_code="OK2026")
            server.session_manager = sessions_ok
            code, paired = _http_request(
                f"{base}/api/v1/pair",
                method="POST",
                body={"pairing_code": "OK2026", "consent_granted": True},
                headers={"Origin": "http://127.0.0.1:3000"},
            )
            self.assertEqual(code, 200)
            self.assertTrue(paired["connected"])
            token = paired["session_token"]
            self.assertTrue(len(token) > 20)

            # 6. Ambil telemetri terautentikasi
            code, snap = _http_request(
                f"{base}/api/v1/telemetry",
                headers={"Authorization": f"Bearer {token}"},
            )
            self.assertEqual(code, 200)
            self.assertIn("cpu", snap)
            self.assertIn("ram", snap)

            # 7. Trigger scan terautentikasi
            code, scan_resp = _http_request(
                f"{base}/api/v1/scan",
                method="POST",
                body={},
                headers={
                    "Authorization": f"Bearer {token}",
                    "Origin": "http://127.0.0.1:3000",
                },
            )
            self.assertEqual(code, 200)
            self.assertTrue(scan_resp["consent_granted"])
            self.assertIn("system", scan_resp["snapshot"])

            # 8. Baca satu frame SSE dari /api/v1/stream
            stream_req = urllib.request.Request(
                f"{base}/api/v1/stream?token={token}",
                method="GET",
            )
            with urllib.request.urlopen(stream_req, timeout=4.0) as stream_resp:
                event_line = stream_resp.readline().decode("utf-8").strip()
                data_line = stream_resp.readline().decode("utf-8").strip()
                self.assertEqual(event_line, "event: telemetry")
                self.assertTrue(data_line.startswith("data: "))
                stream_json = json.loads(data_line[6:])
                self.assertIn("cpu", stream_json)

            # 9. Putus koneksi dan pastikan token tidak lagi berlaku
            code, disc = _http_request(
                f"{base}/api/v1/disconnect",
                method="POST",
                body={},
                headers={
                    "Authorization": f"Bearer {token}",
                    "Origin": "http://127.0.0.1:3000",
                },
            )
            self.assertEqual(code, 200)
            self.assertFalse(disc["connected"])

            code, _ = _http_request(
                f"{base}/api/v1/telemetry",
                headers={"Authorization": f"Bearer {token}"},
            )
            self.assertEqual(code, 401)
        finally:
            server.shutdown()
            server.server_close()

    def _sample_telemetry(self, **overrides: dict) -> dict:
        base = {
            "collected_at": "2026-12-09T04:00:00+00:00",
            "agent_version": "1.1.0",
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

    def test_04_telemetry_validation_rejects_missing_consent_or_invalid_ranges(self) -> None:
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

    def test_05_telemetry_rules_forward_chaining_matches_and_no_match(self) -> None:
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

    def test_06_local_diagnosis_persisted_in_agent_sync_queue(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_path = Path(tmp_dir) / "agent_sync.db"
            store = LocalDiagnosisStore(db_path)

            overload = self._sample_telemetry(
                cpu={"utilization_percent": 92.0, "status": "critical"},
                ram={"utilization_percent": 88.0, "status": "critical"},
            )
            diagnosis = run_local_diagnosis(telemetry=overload, consent_granted=True)
            saved = store.save_diagnosis(diagnosis)
            self.assertEqual(saved["sync_status"], "pending")

            detail = store.get_diagnosis(diagnosis["diagnosis_id"])
            self.assertIsNotNone(detail)
            assert detail is not None
            self.assertEqual(detail["payload"]["source_type"], "local_agent")
            self.assertGreaterEqual(len(detail["payload"]["evidence"]), 2)
            self.assertEqual(
                detail["payload"]["telemetry_snapshot"]["system"]["hostname"],
                "FIXIT-PC",
            )

    def test_07_supabase_edge_url_normalization_and_https_enforcement(self) -> None:
        self.assertEqual(
            normalize_edge_functions_base_url("https://abcd1234.supabase.co/"),
            "https://abcd1234.supabase.co/functions/v1",
        )
        self.assertEqual(
            normalize_edge_functions_base_url("https://abcd1234.supabase.co/functions/v1"),
            "https://abcd1234.supabase.co/functions/v1",
        )
        self.assertEqual(
            normalize_edge_functions_base_url("http://127.0.0.1:54321"),
            "http://127.0.0.1:54321/functions/v1",
        )
        with self.assertRaises(ValueError):
            validate_cloud_base_url("http://insecure-remote.example.com")
        with self.assertRaises(ValueError):
            validate_cloud_base_url("")

    def test_08_health_system_info_vercel_pna_dns_rebinding_and_port_conflict(self) -> None:
        from agent.main import _check_port_available
        from agent.main import main as agent_main

        collector = HardwareCollector(min_interval_seconds=0.1)
        sessions = PairingSessionManager(initial_pairing_code="VERCEL1")
        server = AgentHttpServer(("127.0.0.1", 0), collector, sessions)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{port}"
        vercel_origin = "https://fix-it-sistem-pakar-diagnosis.vercel.app"

        try:
            code, health = _http_request(
                f"{base}/health",
                headers={"Origin": vercel_origin},
            )
            self.assertEqual(code, 200)
            self.assertEqual(health["status"], "ok")
            self.assertEqual(health["service"], "FixIt Diagnostic Agent")
            self.assertTrue(health["version"])

            preflight_req = urllib.request.Request(
                f"{base}/health",
                method="OPTIONS",
                headers={
                    "Origin": vercel_origin,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Private-Network": "true",
                },
            )
            with urllib.request.urlopen(preflight_req, timeout=4.0) as resp:
                self.assertEqual(resp.status, 204)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), vercel_origin)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")

            code, _ = _http_request(
                f"{base}/health",
                headers={"Origin": "https://attacker-phishing.vercel.app"},
            )
            self.assertEqual(code, 403)

            code, _ = _http_request(
                f"{base}/health",
                headers={"Host": f"evil-rebinding.example:{port}"},
            )
            self.assertEqual(code, 403)

            code, _ = _http_request(f"{base}/system-info")
            self.assertEqual(code, 401)

            code, paired = _http_request(
                f"{base}/api/v1/pair",
                method="POST",
                body={"pairing_code": "VERCEL1", "consent_granted": True},
                headers={"Origin": vercel_origin},
            )
            self.assertEqual(code, 200)
            token = paired["session_token"]

            code, sys_info = _http_request(
                f"{base}/system-info",
                headers={
                    "Authorization": f"Bearer {token}",
                    "Origin": vercel_origin,
                },
            )
            self.assertEqual(code, 200)
            self.assertIn("system", sys_info)
            self.assertIn("cpu", sys_info)
            self.assertIn("ram", sys_info)
            self.assertIn("storage", sys_info)

            avail, _ = _check_port_available("127.0.0.1", port)
            self.assertFalse(avail)
            exit_code = agent_main(["--port", str(port), "--no-pause"])
            self.assertEqual(exit_code, 1)
        finally:
            server.shutdown()
            server.server_close()

    def test_09_pairing_and_session_ttl_expiration(self) -> None:
        mgr = PairingSessionManager(
            initial_pairing_code="TTL123",
            pairing_ttl_seconds=5.0,
            session_ttl_seconds=5.0,
        )
        self.assertGreater(mgr.get_pairing_expires_in(), 0)

        mgr._pairing_issued_at -= 10.0  # noqa: SLF001
        ok, code, _, token = mgr.pair("TTL123", consent_granted=True, origin="https://fixit-ten-orcin.vercel.app")
        self.assertFalse(ok)
        self.assertEqual(code, 410)
        self.assertIsNone(token)
        self.assertNotEqual(mgr.pairing_code, "TTL123")

        old_code = mgr.pairing_code
        mgr._pairing_issued_at -= 10.0  # noqa: SLF001
        rotated = mgr.refresh_pairing_code_if_expired()
        self.assertIsNotNone(rotated)
        self.assertNotEqual(rotated, old_code)

        ok, code, _, active_token = mgr.pair(
            mgr.pairing_code,
            consent_granted=True,
            origin="https://fixit-ten-orcin.vercel.app",
        )
        self.assertTrue(ok)
        self.assertEqual(code, 200)
        self.assertIsNotNone(active_token)
        self.assertTrue(mgr.is_paired())
        self.assertTrue(mgr.validate_token(active_token))

        mgr._paired_at -= 10.0  # noqa: SLF001
        self.assertFalse(mgr.is_paired())
        self.assertFalse(mgr.validate_token(active_token))

    def test_10_diagnostics_endpoint_and_production_vercel_origin(self) -> None:
        collector = HardwareCollector(min_interval_seconds=0.1)
        sessions = PairingSessionManager(initial_pairing_code="DIAG47")
        server = AgentHttpServer(("127.0.0.1", 0), collector, sessions)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{port}"
        prod_origin = "https://fixit-ten-orcin.vercel.app"

        try:
            code, health = _http_request(f"{base}/health", headers={"Origin": prod_origin})
            self.assertEqual(code, 200)
            self.assertIn("pairing_expires_in_seconds", health)

            code, _ = _http_request(
                f"{base}/diagnostics",
                method="POST",
                body={"operation": "system_snapshot"},
                headers={"Origin": prod_origin},
            )
            self.assertEqual(code, 401)

            code, paired = _http_request(
                f"{base}/api/v1/pair",
                method="POST",
                body={"pairing_code": "DIAG47", "consent_granted": True},
                headers={"Origin": prod_origin},
            )
            self.assertEqual(code, 200)
            self.assertIn("expires_in_seconds", paired)
            token = paired["session_token"]

            code, diag_ok = _http_request(
                f"{base}/diagnostics",
                method="POST",
                body={"operation": "cpu_memory_check"},
                headers={"Authorization": f"Bearer {token}", "Origin": prod_origin},
            )
            self.assertEqual(code, 200)
            self.assertEqual(diag_ok["status"], "completed")
            self.assertTrue(diag_ok["read_only"])
            self.assertEqual([f["component"] for f in diag_ok["findings"]], ["cpu", "ram"])

            code, _ = _http_request(
                f"{base}/diagnostics",
                method="POST",
                body={"command": "whoami"},
                headers={"Authorization": f"Bearer {token}", "Origin": prod_origin},
            )
            self.assertEqual(code, 422)

            code, _ = _http_request(
                f"{base}/diagnostics",
                method="POST",
                body={"operation": "arbitrary_shell"},
                headers={"Authorization": f"Bearer {token}", "Origin": prod_origin},
            )
            self.assertEqual(code, 422)
        finally:
            server.shutdown()
            server.server_close()

    def test_11_agent_direct_script_invocation_and_health_verification(self) -> None:
        from agent.main import verify_local_health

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

        collector = HardwareCollector(min_interval_seconds=0.1)
        sessions = PairingSessionManager(initial_pairing_code="HLTH01")
        server = AgentHttpServer(("127.0.0.1", 0), collector, sessions)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            ok, err = verify_local_health("127.0.0.1", port, timeout_seconds=3.0)
            self.assertTrue(ok, msg=err)
        finally:
            server.shutdown()
            server.server_close()

        ok_closed, _ = verify_local_health("127.0.0.1", port, timeout_seconds=0.6)
        self.assertFalse(ok_closed)

    def test_12_config_file_and_additive_allowed_origins(self) -> None:
        from agent.security import get_allowed_origins, is_origin_allowed

        with tempfile.TemporaryDirectory() as tmp_dir:
            cfg_path = Path(tmp_dir) / "config.json"
            cfg_path.write_text(
                json.dumps({"allowed_origins": ["https://custom-fixit.example.com/"]}),
                encoding="utf-8",
            )
            old_env = os.environ.get("FIXIT_AGENT_ALLOWED_ORIGINS")
            old_cfg = os.environ.get("FIXIT_AGENT_CONFIG")
            os.environ["FIXIT_AGENT_ALLOWED_ORIGINS"] = "https://staging.example.com"
            os.environ["FIXIT_AGENT_CONFIG"] = str(cfg_path)
            try:
                origins = get_allowed_origins()
                self.assertIn("https://fixit-ten-orcin.vercel.app", origins)
                self.assertIn("https://staging.example.com", origins)
                self.assertIn("https://custom-fixit.example.com", origins)
                self.assertTrue(is_origin_allowed("https://fixit-ten-orcin.vercel.app"))
                self.assertTrue(is_origin_allowed("https://custom-fixit.example.com"))
                self.assertFalse(is_origin_allowed("https://evil.example.com"))
            finally:
                if old_env is None:
                    os.environ.pop("FIXIT_AGENT_ALLOWED_ORIGINS", None)
                else:
                    os.environ["FIXIT_AGENT_ALLOWED_ORIGINS"] = old_env
                if old_cfg is None:
                    os.environ.pop("FIXIT_AGENT_CONFIG", None)
                else:
                    os.environ["FIXIT_AGENT_CONFIG"] = old_cfg

    def test_13_full_end_to_end_agent_to_local_forward_chaining_flow(self) -> None:
        collector = HardwareCollector(min_interval_seconds=0.1)
        sessions = PairingSessionManager(initial_pairing_code="E2E999")
        with tempfile.TemporaryDirectory() as tmp_dir:
            local_store = LocalDiagnosisStore(Path(tmp_dir) / "e2e_sync.db")
            server = AgentHttpServer(("127.0.0.1", 0), collector, sessions, local_store=local_store)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{port}"
            vercel_origin = "https://fixit-ten-orcin.vercel.app"

            try:
                code, health = _http_request(
                    f"{base}/api/v1/health",
                    headers={"Origin": vercel_origin},
                )
                self.assertEqual(code, 200)
                self.assertEqual(health["status"], "ready")
                self.assertFalse(health["paired"])
                self.assertTrue(health["requires_pairing"])

                preflight_req = urllib.request.Request(
                    f"{base}/api/v1/pair",
                    method="OPTIONS",
                    headers={
                        "Origin": vercel_origin,
                        "Access-Control-Request-Method": "POST",
                        "Access-Control-Request-Headers": "Content-Type, Authorization",
                        "Access-Control-Request-Private-Network": "true",
                    },
                )
                with urllib.request.urlopen(preflight_req, timeout=4.0) as resp:
                    self.assertEqual(resp.status, 204)
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), vercel_origin)
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")
                    self.assertEqual(resp.headers.get("Access-Control-Max-Age"), "600")

                code, paired = _http_request(
                    f"{base}/api/v1/pair",
                    method="POST",
                    body={"pairing_code": "E2E999", "consent_granted": True},
                    headers={"Origin": vercel_origin},
                )
                self.assertEqual(code, 200)
                self.assertTrue(paired["connected"])
                token = paired["session_token"]

                code, telemetry = _http_request(
                    f"{base}/api/v1/telemetry",
                    headers={"Authorization": f"Bearer {token}", "Origin": vercel_origin},
                )
                self.assertEqual(code, 200)
                self.assertIn("cpu", telemetry)

                code, diag_res = _http_request(
                    f"{base}/api/v1/diagnose",
                    method="POST",
                    body={"consent_granted": True, "symptom_ids": ["G01", "G02"]},
                    headers={"Authorization": f"Bearer {token}", "Origin": vercel_origin},
                )
                self.assertEqual(code, 200)
                self.assertEqual(diag_res["diagnosis"]["execution_mode"], "local_forward_chaining")
                self.assertIn("inference_trace", diag_res["diagnosis"])

                code, disc = _http_request(
                    f"{base}/api/v1/disconnect",
                    method="POST",
                    body={},
                    headers={"Authorization": f"Bearer {token}", "Origin": vercel_origin},
                )
                self.assertEqual(code, 200)
                self.assertFalse(disc["connected"])

                code, _ = _http_request(
                    f"{base}/api/v1/telemetry",
                    headers={"Authorization": f"Bearer {token}", "Origin": vercel_origin},
                )
                self.assertEqual(code, 401)
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
