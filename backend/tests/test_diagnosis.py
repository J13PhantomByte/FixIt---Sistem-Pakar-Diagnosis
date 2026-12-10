"""Pengujian fungsional dan keamanan untuk mesin Forward Chaining & Knowledge Base FixIt."""

from __future__ import annotations

import unittest

from backend.app.engine.forward_chaining import run_forward_chaining
from backend.app.engine.telemetry_mapper import (
    diagnose_from_telemetry,
    validate_telemetry_payload_stdlib,
)
from backend.app.knowledge_base.data import CATEGORIES, RULES, SYMPTOMS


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

    def test_06_gejala_kosong_dan_input_aman(self) -> None:
        result = run_forward_chaining([])
        self.assertEqual(result["status"], "no_valid_symptoms")
        self.assertEqual(result["matched_rules"], [])
        self.assertGreaterEqual(len(CATEGORIES), 6)
        self.assertGreaterEqual(len(RULES), 12)
        self.assertGreaterEqual(len(SYMPTOMS), 30)

    def test_07_gejala_tidak_dikenal(self) -> None:
        result = run_forward_chaining(["G999", "UNKNOWN_FACT", "<script>alert(1)</script>"])
        self.assertEqual(result["status"], "no_valid_symptoms")
        self.assertEqual(result["matched_rules"], [])
        self.assertEqual(
            result["unknown_symptoms"],
            ["G999", "UNKNOWN_FACT", "<SCRIPT>ALERT(1)</SCRIPT>"],
        )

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

    def test_10_telemetry_validator_dan_r10_tampilan(self) -> None:
        result = run_forward_chaining(["G25", "G26"], category_id="tampilan_audio")
        self.assertEqual(result["status"], "full_match")
        self.assertEqual(result["matched_rules"][0]["rule_id"], "R10")
        self.assertEqual(result["matched_rules"][0]["match_percentage"], 100.0)

        ok_missing, err_missing = validate_telemetry_payload_stdlib(
            {"consent_granted": False, "telemetry": {}}
        )
        self.assertFalse(ok_missing)
        self.assertIsNotNone(err_missing)

        snap = {
            "cpu": {"utilization_percent": 94.0, "temperature_celsius": 54.0, "status": "critical"},
            "ram": {"utilization_percent": 91.0, "status": "critical"},
            "storage": {"utilization_percent": 35.0, "status": "normal"},
            "gpu": {"status": "unsupported"},
            "battery": {"present": False, "status": "unsupported"},
            "network": {"connected": True},
            "system": {"os_family": "windows", "os_name": "Windows 11", "architecture": "AMD64"},
        }
        ok_valid, err_valid = validate_telemetry_payload_stdlib(
            {"consent_granted": True, "telemetry": snap}
        )
        self.assertTrue(ok_valid, msg=err_valid)
        diag = diagnose_from_telemetry(snap)
        self.assertEqual(diag["status"], "full_match")
        self.assertIn("R13", [r["rule_id"] for r in diag["matched_rules"]])


if __name__ == "__main__":
    unittest.main(verbosity=2)
