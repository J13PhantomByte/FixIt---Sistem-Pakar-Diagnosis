"""Pengujian fungsional dan keamanan untuk mesin Forward Chaining, CLI Bridge, dan SQLite."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from backend.app.cli_bridge import handle_command
from backend.app.engine.forward_chaining import run_forward_chaining
from backend.app.models.database import SQLiteDiagnosisRepository


class TestFixItExpertSystem(unittest.TestCase):
    def test_01_laptop_lambat_ram_tinggi(self) -> None:
        result = run_forward_chaining(["G01", "G02", "G03"], category_id="performa")
        self.assertEqual(result["status"], "full_match")
        rule_ids = [r["rule_id"] for r in result["matched_rules"]]
        self.assertIn("R01", rule_ids)
        r01 = next(r for r in result["matched_rules"] if r["rule_id"] == "R01")
        self.assertEqual(r01["match_percentage"], 100.0)
        self.assertEqual(r01["match_type"], "full")
        self.assertGreaterEqual(len(r01["solutions"]), 3)

    def test_02_laptop_overheating(self) -> None:
        result = run_forward_chaining(["G06", "G07", "G08", "G09"], category_id="suhu_daya")
        self.assertEqual(result["status"], "full_match")
        r02 = next(r for r in result["matched_rules"] if r["rule_id"] == "R02")
        self.assertEqual(r02["match_percentage"], 100.0)
        self.assertEqual(r02["title"], "Overheating dan Sistem Pendinginan Terhambat")

    def test_03_komputer_tidak_bisa_booting(self) -> None:
        result = run_forward_chaining(["G10", "G11", "G12"], category_id="boot_sistem")
        self.assertEqual(result["status"], "full_match")
        r03 = next(r for r in result["matched_rules"] if r["rule_id"] == "R03")
        self.assertEqual(r03["match_percentage"], 100.0)
        self.assertEqual(r03["derived_fact"], "F_BOOT_FAILURE")

    def test_04_wifi_tidak_terdeteksi(self) -> None:
        result = run_forward_chaining(["G14", "G15", "G16"], category_id="jaringan")
        self.assertEqual(result["status"], "full_match")
        r04 = next(r for r in result["matched_rules"] if r["rule_id"] == "R04")
        self.assertEqual(r04["match_percentage"], 100.0)
        self.assertEqual(r04["derived_fact"], "F_WIFI_ADAPTER_FAULT")

    def test_05_komputer_mengalami_freeze(self) -> None:
        result = run_forward_chaining(["G17", "G18", "G04"], category_id="boot_sistem")
        self.assertEqual(result["status"], "full_match")
        r05 = next(r for r in result["matched_rules"] if r["rule_id"] == "R05")
        self.assertEqual(r05["match_percentage"], 100.0)
        self.assertEqual(r05["derived_fact"], "F_SYSTEM_FREEZE")

    def test_06_gejala_kosong_ditolak(self) -> None:
        status_code, body = handle_command({"action": "diagnose", "symptom_ids": []})
        self.assertEqual(status_code, 422)
        self.assertIn("detail", body)

    def test_07_gejala_tidak_dikenal(self) -> None:
        result = run_forward_chaining(["G999", "UNKNOWN_FACT"])
        self.assertEqual(result["status"], "no_valid_symptoms")
        self.assertEqual(result["matched_rules"], [])
        self.assertEqual(result["unknown_symptoms"], ["G999", "UNKNOWN_FACT"])

    def test_08_beberapa_gejala_sekaligus_lintas_kategori(self) -> None:
        result = run_forward_chaining(["G01", "G02", "G03", "G06", "G07", "G08", "G09"])
        self.assertEqual(result["status"], "full_match")
        full_rule_ids = [
            r["rule_id"] for r in result["matched_rules"] if r["match_type"] == "full"
        ]
        self.assertIn("R01", full_rule_ids)
        self.assertIn("R02", full_rule_ids)

    def test_09_tidak_ada_aturan_cocok(self) -> None:
        # G03 hanya 1 dari 3 kondisi pada R01 (33.3% < ambang batas 50%)
        result = run_forward_chaining(["G03"])
        self.assertEqual(result["status"], "no_match")
        self.assertEqual(result["matched_rules"], [])

    def test_10_input_tidak_valid_dan_keamanan(self) -> None:
        # SQL injection / XSS payload pada symptom_ids ditolak regex validator
        code_xss, _ = handle_command(
            {"action": "diagnose", "symptom_ids": ["<script>alert(1)</script>"]}
        )
        self.assertEqual(code_xss, 422)

        # Melebihi batas maksimal 15 gejala per request ditolak
        too_many = [f"G{i:02d}" for i in range(1, 20)]
        code_limit, _ = handle_command({"action": "diagnose", "symptom_ids": too_many})
        self.assertEqual(code_limit, 400)

        # Kategori tidak valid ditolak
        code_cat, _ = handle_command(
            {"action": "diagnose", "symptom_ids": ["G01", "G02"], "category_id": "invalid_cat"}
        )
        self.assertEqual(code_cat, 400)

    def test_11_sqlite_repository_crud(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_path = Path(tmp_dir) / "test_fixit.db"
            repo = SQLiteDiagnosisRepository(db_path)
            result = run_forward_chaining(["G25", "G26"], category_id="tampilan_audio")
            saved = repo.save_diagnosis("tampilan_audio", result)

            history = repo.list_history()
            self.assertEqual(len(history), 1)
            self.assertEqual(history[0]["id"], saved["id"])
            self.assertEqual(history[0]["highest_match_pct"], 100.0)

            detail = repo.get_history_by_id(saved["id"])
            self.assertIsNotNone(detail)
            assert detail is not None
            self.assertEqual(detail["matched_rules"][0]["rule_id"], "R10")

            deleted = repo.delete_history_by_id(saved["id"])
            self.assertTrue(deleted)
            self.assertIsNone(repo.get_history_by_id(saved["id"]))


try:
    from fastapi.testclient import TestClient

    from backend.app.main import create_app

    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False


@unittest.skipUnless(HAS_FASTAPI, "FastAPI/httpx belum terpasang di environment ini")
class TestFastApiEndpoints(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(create_app())

    def test_health_and_categories_and_security_headers(self) -> None:
        resp = self.client.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")
        body = resp.json()
        self.assertEqual(body["status"], "ok")
        self.assertGreaterEqual(body["rules_count"], 12)

        cats = self.client.get("/api/categories")
        self.assertEqual(cats.status_code, 200)
        self.assertGreaterEqual(len(cats.json()["categories"]), 6)

    def test_diagnose_validation_and_inference(self) -> None:
        bad = self.client.post("/api/diagnose", json={"symptom_ids": []})
        self.assertEqual(bad.status_code, 422)

        ok = self.client.post(
            "/api/diagnose",
            json={"category_id": "performa", "symptom_ids": ["G01", "G02", "G03"], "save_history": False},
        )
        self.assertEqual(ok.status_code, 200)
        data = ok.json()
        self.assertEqual(data["status"], "full_match")
        self.assertEqual(data["matched_rules"][0]["rule_id"], "R01")


if __name__ == "__main__":
    unittest.main(verbosity=2)

