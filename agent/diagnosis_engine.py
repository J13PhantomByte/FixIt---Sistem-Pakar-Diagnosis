"""Mesin Diagnosis Lokal (Knowledge Base + Forward Chaining) untuk FixIt Diagnostic Agent.

Menjalankan seluruh inferensi Forward Chaining secara lokal pada komputer pengguna
tanpa bergantung pada koneksi internet atau backend cloud.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from agent.fact_processor import build_local_facts
from agent.version import AGENT_VERSION
from backend.app.engine.forward_chaining import FORMULA_EXPLANATION, run_forward_chaining
from backend.app.knowledge_base.data import KNOWLEDGE_BASE_VERSION, RULES, SYMPTOMS


def get_knowledge_base_metadata() -> dict[str, Any]:
    """Mengembalikan metadata basis pengetahuan lokal yang dibundel di Agent."""
    return {
        "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
        "rules_count": len(RULES),
        "symptoms_count": len(SYMPTOMS),
    }


def extract_safe_device_info(telemetry: dict[str, Any]) -> dict[str, Any]:
    """Mengekstrak ringkasan info perangkat aman untuk metadata diagnosis."""
    system_info = telemetry.get("system") or {}
    cpu_info = telemetry.get("cpu") or {}
    ram_info = telemetry.get("ram") or {}
    storage_info = telemetry.get("storage") or {}
    return {
        "os_family": system_info.get("os_family", "unknown"),
        "os_name": system_info.get("os_name", "Unknown OS"),
        "os_version": system_info.get("os_version", ""),
        "hostname": system_info.get("hostname", "unknown-host"),
        "architecture": system_info.get("architecture", "unknown"),
        "processor_name": cpu_info.get("processor_name"),
        "ram_total_gb": ram_info.get("total_gb"),
        "storage_total_gb": storage_info.get("total_gb"),
    }


def run_local_diagnosis(
    telemetry: dict[str, Any],
    user_symptom_ids: list[str] | None = None,
    category_id: str | None = None,
    device_id: str | None = None,
    diagnosis_id: str | None = None,
    job_id: str | None = None,
    consent_granted: bool = True,
) -> dict[str, Any]:
    """Menjalankan Forward Chaining lokal dan membangun paket hasil diagnosis siap sinkronisasi."""
    if not consent_granted:
        raise ValueError("Persetujuan pengguna wajib diberikan sebelum menjalankan diagnosis.")

    record_uuid = diagnosis_id or str(uuid.uuid4())
    evaluated_at = datetime.now(timezone.utc).isoformat()
    facts_bundle = build_local_facts(telemetry, user_symptom_ids=user_symptom_ids)
    fact_ids: list[str] = facts_bundle["fact_ids"]
    evidence: list[dict[str, Any]] = facts_bundle["evidence"]
    unsupported_sensors: list[str] = facts_bundle["unsupported_sensors"]
    device_info = extract_safe_device_info(telemetry)

    if not fact_ids:
        result: dict[str, Any] = {
            "diagnosis_id": record_uuid,
            "job_id": job_id,
            "idempotency_key": record_uuid,
            "timestamp": evaluated_at,
            "diagnosed_at": evaluated_at,
            "source_type": "local_agent",
            "execution_mode": "local_forward_chaining",
            "consent_granted": True,
            "agent_version": AGENT_VERSION,
            "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
            "device_id": device_id,
            "device_info": device_info,
            "status": "no_match",
            "category_id": category_id,
            "selected_symptoms": [],
            "unknown_symptoms": facts_bundle["rejected_symptoms"],
            "collected_facts": [],
            "evidence": [],
            "unsupported_sensors": unsupported_sensors,
            "matched_rules": [],
            "top_conclusion": None,
            "highest_match_pct": 0.0,
            "solutions": [],
            "inference_trace": [
                "Langkah 1 (Pemetaan Fakta Lokal): Tidak ada metrik perangkat keras terukur yang melampaui ambang batas peringatan/kritis maupun gejala tambahan yang dipilih."
            ],
            "formula_explanation": FORMULA_EXPLANATION,
            "summary_message": (
                "Tidak ada aturan diagnosis yang cocok. "
                "Tidak ada ambang batas masalah pada sensor yang terbaca saat pemindaian lokal; "
                "hal ini bukan jaminan perangkat bebas gangguan pada komponen yang sensornya tidak didukung."
            ),
            "telemetry_snapshot": telemetry,
        }
        return result

    fc_result = run_forward_chaining(selected_symptom_ids=fact_ids, category_id=category_id)
    matched_rules: list[dict[str, Any]] = fc_result.get("matched_rules", [])
    if not matched_rules:
        fc_result["status"] = "no_match"
        fc_result["summary_message"] = (
            "Tidak ada aturan diagnosis yang cocok. "
            "Sebagian metrik/gejala terdeteksi di Agent lokal, tetapi belum membentuk kombinasi kondisi "
            "minimal 50% untuk menyimpulkan satu aturan masalah spesifik."
        )

    top_rule = matched_rules[0] if matched_rules else None
    top_conclusion = top_rule["title"] if top_rule else None
    highest_match_pct = float(top_rule["match_percentage"]) if top_rule else 0.0

    aggregated_solutions: list[str] = []
    seen_solutions: set[str] = set()
    for rule in matched_rules:
        for step in rule.get("solutions", []):
            if step not in seen_solutions:
                seen_solutions.add(step)
                aggregated_solutions.append(step)

    fc_result["diagnosis_id"] = record_uuid
    fc_result["job_id"] = job_id
    fc_result["idempotency_key"] = record_uuid
    fc_result["timestamp"] = evaluated_at
    fc_result["diagnosed_at"] = evaluated_at
    fc_result["source_type"] = "local_agent"
    fc_result["execution_mode"] = "local_forward_chaining"
    fc_result["consent_granted"] = True
    fc_result["agent_version"] = AGENT_VERSION
    fc_result["knowledge_base_version"] = KNOWLEDGE_BASE_VERSION
    fc_result["device_id"] = device_id
    fc_result["device_info"] = device_info
    fc_result["collected_facts"] = fact_ids
    fc_result["evidence"] = evidence
    fc_result["unsupported_sensors"] = unsupported_sensors
    fc_result["top_conclusion"] = top_conclusion
    fc_result["highest_match_pct"] = highest_match_pct
    fc_result["solutions"] = aggregated_solutions
    fc_result["telemetry_snapshot"] = telemetry

    unknown_set = list(fc_result.get("unknown_symptoms", []))
    for item in facts_bundle["rejected_symptoms"]:
        if item not in unknown_set:
            unknown_set.append(item)
    fc_result["unknown_symptoms"] = unknown_set
    return fc_result
