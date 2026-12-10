"""Prosesor Fakta untuk FixIt Local Diagnostic Agent.

Mengubah hasil pembacaan perangkat keras read-only dan gejala tambahan yang disetujui
pengguna menjadi himpunan fakta terstruktur untuk mesin Forward Chaining lokal.
Sensor yang tidak tersedia dicatat eksplisit pada unsupported_sensors dan tidak pernah
dianggap sebagai kondisi normal.
"""

from __future__ import annotations

import re
from typing import Any

from backend.app.engine.telemetry_mapper import extract_facts_from_telemetry
from backend.app.knowledge_base.data import SYMPTOMS

_VALID_SYMPTOM_IDS = {symptom.id for symptom in SYMPTOMS}
_SAFE_SYMPTOM_RE = re.compile(r"^[A-Za-z0-9_-]{2,16}$")


def build_local_facts(
    telemetry: dict[str, Any],
    user_symptom_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Menggabungkan fakta dari telemetri perangkat keras dan gejala opsional dari pengguna."""
    extracted = extract_facts_from_telemetry(telemetry)
    fact_ids: list[str] = list(extracted["fact_ids"])
    evidence: list[dict[str, Any]] = list(extracted["evidence"])
    unsupported_sensors: list[str] = list(extracted["unsupported_sensors"])

    user_selected_valid: list[str] = []
    rejected_symptoms: list[str] = []

    if user_symptom_ids:
        for raw_id in user_symptom_ids:
            if not isinstance(raw_id, str):
                continue
            cleaned = raw_id.strip().upper()
            if not cleaned or not _SAFE_SYMPTOM_RE.match(cleaned):
                rejected_symptoms.append(str(raw_id))
                continue
            if cleaned in _VALID_SYMPTOM_IDS:
                user_selected_valid.append(cleaned)
                if cleaned not in fact_ids:
                    fact_ids.append(cleaned)
            else:
                rejected_symptoms.append(cleaned)

    return {
        "fact_ids": fact_ids,
        "telemetry_fact_ids": list(extracted["fact_ids"]),
        "user_symptom_ids": user_selected_valid,
        "rejected_symptoms": rejected_symptoms,
        "evidence": evidence,
        "unsupported_sensors": unsupported_sensors,
    }
