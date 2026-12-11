"""Pemeta Telemetri Perangkat Keras ke Fakta Sistem Pakar (Forward Chaining).

Mengubah angka pembacaan sensor dari FixIt Diagnostic Agent menjadi fakta gejala
berdasarkan ambang batas teknis terdokumentasi, lalu mengevaluasinya menggunakan
mesin Forward Chaining yang sudah ada.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from backend.app.engine.forward_chaining import run_forward_chaining

THRESHOLDS = {
    "cpu_high_pct": 85.0,
    "cpu_elevated_pct": 75.0,
    "ram_high_pct": 85.0,
    "ram_elevated_pct": 75.0,
    "storage_critical_pct": 90.0,
    "storage_warning_pct": 80.0,
    "cpu_temp_high_c": 85.0,
    "gpu_temp_high_c": 85.0,
    "gpu_util_high_pct": 90.0,
    "battery_health_low_pct": 60.0,
    "battery_critical_pct": 15.0,
    "cpu_throttle_freq_mhz": 1200.0,
}


def extract_facts_from_telemetry(telemetry: dict[str, Any]) -> dict[str, Any]:
    """Mengubah snapshot telemetri menjadi fakta gejala dan daftar bukti terukur."""
    fact_ids: list[str] = []
    evidence: list[dict[str, Any]] = []
    unsupported_sensors: list[str] = []

    def add_fact(
        fact_id: str,
        component: str,
        observed: str,
        threshold: str,
        severity_hint: str,
    ) -> None:
        if fact_id not in fact_ids:
            fact_ids.append(fact_id)
        evidence.append(
            {
                "fact_id": fact_id,
                "component": component,
                "observed": observed,
                "threshold": threshold,
                "status": severity_hint,
            }
        )

    cpu = telemetry.get("cpu") or {}
    ram = telemetry.get("ram") or {}
    storage = telemetry.get("storage") or {}
    gpu = telemetry.get("gpu") or {}
    battery = telemetry.get("battery") or {}
    network = telemetry.get("network") or {}

    cpu_util = cpu.get("utilization_percent")
    cpu_freq = cpu.get("frequency_mhz")
    cpu_temp = cpu.get("temperature_celsius")

    if cpu_util is None:
        unsupported_sensors.append("Utilisasi CPU")
    else:
        if cpu_util >= THRESHOLDS["cpu_high_pct"]:
            add_fact(
                "T01",
                "CPU",
                f"Utilisasi CPU {cpu_util:.1f}%",
                f">= {THRESHOLDS['cpu_high_pct']:.0f}%",
                "critical",
            )
        elif cpu_util >= THRESHOLDS["cpu_elevated_pct"]:
            add_fact(
                "T02",
                "CPU",
                f"Utilisasi CPU {cpu_util:.1f}%",
                f">= {THRESHOLDS['cpu_elevated_pct']:.0f}%",
                "warning",
            )

        if (
            cpu_util >= THRESHOLDS["cpu_elevated_pct"]
            and cpu_freq is not None
            and cpu_freq <= THRESHOLDS["cpu_throttle_freq_mhz"]
        ):
            add_fact(
                "T13",
                "CPU",
                f"Frekuensi CPU {cpu_freq:.0f} MHz saat beban {cpu_util:.1f}%",
                f"<= {THRESHOLDS['cpu_throttle_freq_mhz']:.0f} MHz saat beban tinggi",
                "warning",
            )

    if cpu_temp is None:
        unsupported_sensors.append("Suhu CPU")
    elif cpu_temp >= THRESHOLDS["cpu_temp_high_c"]:
        add_fact(
            "G06",
            "Suhu CPU",
            f"Suhu CPU {cpu_temp:.1f}°C",
            f">= {THRESHOLDS['cpu_temp_high_c']:.0f}°C",
            "critical",
        )

    ram_util = ram.get("utilization_percent")
    if ram_util is None:
        unsupported_sensors.append("Utilisasi RAM")
    else:
        if ram_util >= THRESHOLDS["ram_high_pct"]:
            add_fact(
                "G02",
                "RAM",
                f"Utilisasi RAM {ram_util:.1f}%",
                f">= {THRESHOLDS['ram_high_pct']:.0f}%",
                "critical",
            )
        elif ram_util >= THRESHOLDS["ram_elevated_pct"]:
            add_fact(
                "T04",
                "RAM",
                f"Utilisasi RAM {ram_util:.1f}%",
                f">= {THRESHOLDS['ram_elevated_pct']:.0f}%",
                "warning",
            )

    storage_util = storage.get("utilization_percent")
    if storage_util is None:
        unsupported_sensors.append("Utilisasi Penyimpanan")
    else:
        if storage_util >= THRESHOLDS["storage_critical_pct"]:
            add_fact(
                "G05",
                "Penyimpanan",
                f"Kapasitas disk terpakai {storage_util:.1f}%",
                f">= {THRESHOLDS['storage_critical_pct']:.0f}%",
                "critical",
            )
            add_fact(
                "T06",
                "Penyimpanan",
                f"Kapasitas disk terpakai {storage_util:.1f}%",
                f">= {THRESHOLDS['storage_warning_pct']:.0f}%",
                "warning",
            )
        elif storage_util >= THRESHOLDS["storage_warning_pct"]:
            add_fact(
                "T06",
                "Penyimpanan",
                f"Kapasitas disk terpakai {storage_util:.1f}%",
                f">= {THRESHOLDS['storage_warning_pct']:.0f}%",
                "warning",
            )

    gpu_temp = gpu.get("temperature_celsius")
    gpu_util = gpu.get("utilization_percent")
    if gpu_temp is None:
        unsupported_sensors.append("Suhu GPU")
    elif gpu_temp >= THRESHOLDS["gpu_temp_high_c"]:
        add_fact(
            "T08",
            "GPU",
            f"Suhu GPU {gpu_temp:.1f}°C",
            f">= {THRESHOLDS['gpu_temp_high_c']:.0f}°C",
            "critical",
        )

    if gpu_util is None:
        unsupported_sensors.append("Utilisasi GPU")
    elif gpu_util >= THRESHOLDS["gpu_util_high_pct"]:
        add_fact(
            "T09",
            "GPU",
            f"Utilisasi GPU {gpu_util:.1f}%",
            f">= {THRESHOLDS['gpu_util_high_pct']:.0f}%",
            "warning",
        )

    bat_present = bool(battery.get("present"))
    if not bat_present:
        unsupported_sensors.append("Baterai (tidak terdeteksi / PC desktop)")
    else:
        bat_health = battery.get("health_percent")
        bat_pct = battery.get("percent")
        bat_charging = battery.get("charging")
        if bat_health is None:
            unsupported_sensors.append("Kesehatan Baterai (Battery Health)")
        elif bat_health <= THRESHOLDS["battery_health_low_pct"]:
            add_fact(
                "T10",
                "Baterai",
                f"Kesehatan baterai {bat_health:.1f}%",
                f"<= {THRESHOLDS['battery_health_low_pct']:.0f}%",
                "warning",
            )

        if (
            bat_pct is not None
            and bat_charging is False
            and bat_pct <= THRESHOLDS["battery_critical_pct"]
        ):
            add_fact(
                "T11",
                "Baterai",
                f"Daya baterai {bat_pct:.1f}% tanpa charger",
                f"<= {THRESHOLDS['battery_critical_pct']:.0f}% (tidak mengisi)",
                "critical",
            )

    net_connected = network.get("connected")
    active_adapter = network.get("active_adapter")
    if isinstance(net_connected, bool):
        if net_connected is False:
            add_fact(
                "T12",
                "Jaringan",
                "Koneksi jaringan berstatus terputus",
                "connected == false",
                "warning",
            )
            if not active_adapter:
                add_fact(
                    "T14",
                    "Jaringan",
                    "Tidak ada adapter jaringan aktif",
                    "active_adapter == null",
                    "warning",
                )
    else:
        unsupported_sensors.append("Status Koneksi Jaringan")

    return {
        "fact_ids": fact_ids,
        "evidence": evidence,
        "unsupported_sensors": unsupported_sensors,
    }


def diagnose_from_telemetry(telemetry: dict[str, Any]) -> dict[str, Any]:
    """Menjalankan pemetaan telemetri -> Forward Chaining dengan hasil terstruktur."""
    diagnosis_id = str(uuid.uuid4())
    evaluated_at = datetime.now(timezone.utc).isoformat()
    extracted = extract_facts_from_telemetry(telemetry)
    fact_ids: list[str] = extracted["fact_ids"]
    evidence: list[dict[str, Any]] = extracted["evidence"]
    unsupported_sensors: list[str] = extracted["unsupported_sensors"]

    if not fact_ids:
        return {
            "diagnosis_id": diagnosis_id,
            "timestamp": evaluated_at,
            "source_type": "telemetry",
            "status": "no_match",
            "category_id": None,
            "selected_symptoms": [],
            "unknown_symptoms": [],
            "collected_facts": [],
            "evidence": [],
            "unsupported_sensors": unsupported_sensors,
            "matched_rules": [],
            "inference_trace": [
                "Langkah 1 (Pemetaan Telemetri): Tidak ada metrik perangkat keras terukur yang melampaui ambang batas aturan peringatan maupun kritis."
            ],
            "formula_explanation": (
                "Tingkat kecocokan dihitung dengan rumus: "
                "(Jumlah fakta telemetri yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%."
            ),
            "summary_message": (
                "Tidak ada aturan diagnosis yang cocok. "
                "Tidak ada ambang batas masalah pada sensor yang terbaca saat pemindaian; "
                "hal ini bukan jaminan perangkat bebas dari gangguan pada komponen yang sensornya tidak didukung."
            ),
        }

    fc_result = run_forward_chaining(selected_symptom_ids=fact_ids, category_id=None)
    matched_rules = fc_result.get("matched_rules", [])

    # Jika tidak ada aturan mencapai ambang minimal, patuhi aturan eksplisit tanpa mengklaim sehat
    if not matched_rules:
        fc_result["status"] = "no_match"
        fc_result["summary_message"] = (
            "Tidak ada aturan diagnosis yang cocok. "
            "Sebagian metrik melewati ambang perhatian, tetapi belum membentuk kombinasi kondisi "
            "yang cukup untuk menyimpulkan satu aturan masalah spesifik."
        )

    fc_result["diagnosis_id"] = diagnosis_id
    fc_result["timestamp"] = evaluated_at
    fc_result["source_type"] = "telemetry"
    fc_result["collected_facts"] = fact_ids
    fc_result["evidence"] = evidence
    fc_result["unsupported_sensors"] = unsupported_sensors
    return fc_result


def validate_telemetry_payload_stdlib(payload: dict[str, Any]) -> tuple[bool, str | None]:
    """Validator ringan tanpa Pydantic untuk cli_bridge.py saat berjalan di stdlib Python."""
    if not isinstance(payload, dict):
        return False, "Payload harus berupa objek JSON."
    if payload.get("consent_granted") is not True:
        return False, "Persetujuan pengguna wajib diberikan sebelum mengirim telemetri."
    telemetry = payload.get("telemetry")
    if not isinstance(telemetry, dict):
        return False, "Data telemetry tidak ditemukan atau tidak valid."

    for required_section in ("cpu", "ram", "storage", "system"):
        if not isinstance(telemetry.get(required_section), dict):
            return False, f"Bagian telemetri '{required_section}' tidak lengkap."

    def _in_range(val: Any, low: float, high: float) -> bool:
        if val is None:
            return True
        if not isinstance(val, (int, float)) or isinstance(val, bool):
            return False
        return low <= float(val) <= high

    cpu = telemetry["cpu"]
    ram = telemetry["ram"]
    storage = telemetry["storage"]
    gpu = telemetry.get("gpu") or {}
    battery = telemetry.get("battery") or {}

    if not _in_range(cpu.get("utilization_percent"), 0.0, 100.0):
        return False, "Nilai utilisasi CPU harus berada pada rentang 0 hingga 100%."
    if not _in_range(cpu.get("temperature_celsius"), 0.0, 150.0):
        return False, "Nilai suhu CPU tidak valid."
    if not _in_range(ram.get("utilization_percent"), 0.0, 100.0):
        return False, "Nilai utilisasi RAM harus berada pada rentang 0 hingga 100%."
    if not _in_range(storage.get("utilization_percent"), 0.0, 100.0):
        return False, "Nilai utilisasi penyimpanan harus berada pada rentang 0 hingga 100%."
    if isinstance(gpu, dict):
        if not _in_range(gpu.get("utilization_percent"), 0.0, 100.0):
            return False, "Nilai utilisasi GPU harus berada pada rentang 0 hingga 100%."
        if not _in_range(gpu.get("temperature_celsius"), 0.0, 150.0):
            return False, "Nilai suhu GPU tidak valid."
    if isinstance(battery, dict):
        if not _in_range(battery.get("percent"), 0.0, 100.0):
            return False, "Nilai persentase baterai tidak valid."
        if not _in_range(battery.get("health_percent"), 0.0, 100.0):
            return False, "Nilai kesehatan baterai tidak valid."

    return True, None

