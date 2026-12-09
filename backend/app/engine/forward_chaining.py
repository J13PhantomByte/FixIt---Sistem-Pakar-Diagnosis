"""Mesin Inferensi Forward Chaining untuk FixIt.

Seluruh evaluasi aturan dilakukan menggunakan pencocokan himpunan fakta (working memory)
secara deterministik terhadap basis pengetahuan deklaratif.
Tidak menggunakan eval() atau exec() dalam kondisi apa pun.
"""

from __future__ import annotations

from typing import Any

from backend.app.knowledge_base.data import (
    CATEGORIES,
    RULES,
    SYMPTOMS,
    Rule,
    Symptom,
)

MIN_PARTIAL_MATCH_PERCENT = 50.0

FORMULA_EXPLANATION = (
    "Tingkat kecocokan dihitung dengan rumus: "
    "(Jumlah gejala pengguna yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%. "
    "Angka ini menunjukkan persentase pemenuhan syarat aturan IF-THEN, "
    "bukan probabilitas statistik atau kepastian mutlak."
)

_SYMPTOM_MAP: dict[str, Symptom] = {symptom.id: symptom for symptom in SYMPTOMS}
_CATEGORY_MAP = {category.id: category for category in CATEGORIES}


def _build_reason_text(
    rule: Rule,
    matched_labels: list[str],
    missing_labels: list[str],
    is_full_match: bool,
) -> str:
    matched_joined = "; ".join(matched_labels)
    if is_full_match:
        return (
            f"Aturan {rule.id} terpenuhi penuh karena seluruh {len(rule.conditions)} kondisi "
            f"cocok dengan gejala yang Anda pilih ({matched_joined}). {rule.explanation}"
        )
    missing_joined = "; ".join(missing_labels)
    return (
        f"Aturan {rule.id} terpenuhi sebagian ({len(matched_labels)} dari {len(rule.conditions)} kondisi): "
        f"gejala yang cocok meliputi ({matched_joined}). "
        f"Kondisi lain pada aturan ini yang belum Anda laporkan: ({missing_joined}). {rule.explanation}"
    )


def run_forward_chaining(
    selected_symptom_ids: list[str],
    category_id: str | None = None,
) -> dict[str, Any]:
    """Menjalankan inferensi Forward Chaining dari kumpulan gejala pengguna."""

    deduped_ids: list[str] = []
    seen: set[str] = set()
    for raw_id in selected_symptom_ids:
        cleaned = raw_id.strip().upper()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            deduped_ids.append(cleaned)

    valid_symptoms: list[Symptom] = []
    unknown_symptoms: list[str] = []

    for sym_id in deduped_ids:
        symptom = _SYMPTOM_MAP.get(sym_id)
        if symptom is not None:
            valid_symptoms.append(symptom)
        else:
            unknown_symptoms.append(sym_id)

    selected_summary = [
        {
            "id": s.id,
            "label": s.label,
            "description": s.description,
        }
        for s in valid_symptoms
    ]

    if not valid_symptoms:
        return {
            "status": "no_valid_symptoms",
            "category_id": category_id,
            "selected_symptoms": [],
            "unknown_symptoms": unknown_symptoms,
            "matched_rules": [],
            "inference_trace": [
                "Working memory tidak menerima fakta gejala yang terdaftar pada basis pengetahuan."
            ],
            "formula_explanation": FORMULA_EXPLANATION,
            "summary_message": (
                "Tidak ada gejala valid yang ditemukan dalam basis pengetahuan. "
                "Periksa kembali pilihan gejala Anda sebelum menjalankan diagnosis."
            ),
        }

    # Inisialisasi Working Memory dengan fakta awal dari pengguna
    working_memory: set[str] = {s.id for s in valid_symptoms}
    inference_trace: list[str] = [
        f"Langkah 1 (Inisialisasi Fakta): Working memory diisi {len(working_memory)} fakta gejala ({', '.join(s.id for s in valid_symptoms)})."
    ]

    candidate_results: list[dict[str, Any]] = []
    fired_facts: list[str] = []

    for rule in RULES:
        matched_ids = [cid for cid in rule.conditions if cid in working_memory]
        missing_ids = [cid for cid in rule.conditions if cid not in working_memory]
        matched_count = len(matched_ids)
        total_conditions = len(rule.conditions)

        if matched_count == 0 or total_conditions == 0:
            continue

        match_percentage = round((matched_count / total_conditions) * 100.0, 1)
        is_full_match = matched_count == total_conditions

        # Ambang batas agar aturan dengan 1 kecocokan lemah dari banyak syarat tidak memicu hasil semu
        qualifies = is_full_match or (
            match_percentage >= MIN_PARTIAL_MATCH_PERCENT and matched_count >= 1
        )
        if not qualifies:
            continue

        matched_symptoms_detail = [
            {"id": cid, "label": _SYMPTOM_MAP[cid].label}
            for cid in matched_ids
            if cid in _SYMPTOM_MAP
        ]
        missing_symptoms_detail = [
            {"id": cid, "label": _SYMPTOM_MAP[cid].label}
            for cid in missing_ids
            if cid in _SYMPTOM_MAP
        ]

        if is_full_match and rule.derived_fact not in working_memory:
            working_memory.add(rule.derived_fact)
            fired_facts.append(rule.derived_fact)
            inference_trace.append(
                f"Langkah Evaluasi ({rule.id}): Seluruh kondisi ({', '.join(rule.conditions)}) terpenuhi. "
                f"Menambahkan fakta kesimpulan {rule.derived_fact} ke working memory."
            )
        else:
            inference_trace.append(
                f"Langkah Evaluasi ({rule.id}): Terpenuhi sebagian {matched_count}/{total_conditions} "
                f"kondisi ({match_percentage}%): cocok pada ({', '.join(matched_ids)})."
            )

        category_obj = _CATEGORY_MAP.get(rule.category_id)
        candidate_results.append(
            {
                "rule_id": rule.id,
                "title": rule.title,
                "category_id": rule.category_id,
                "category_name": category_obj.name if category_obj else rule.category_id,
                "severity": rule.severity,
                "match_type": "full" if is_full_match else "partial",
                "match_label": "Terpenuhi Penuh" if is_full_match else "Terpenuhi Sebagian",
                "match_percentage": match_percentage,
                "matched_count": matched_count,
                "total_conditions": total_conditions,
                "matched_symptoms": matched_symptoms_detail,
                "missing_symptoms": missing_symptoms_detail,
                "conclusion": rule.conclusion,
                "reason": _build_reason_text(
                    rule=rule,
                    matched_labels=[item["label"] for item in matched_symptoms_detail],
                    missing_labels=[item["label"] for item in missing_symptoms_detail],
                    is_full_match=is_full_match,
                ),
                "solutions": list(rule.solutions),
                "derived_fact": rule.derived_fact,
            }
        )

    # Urutkan deterministik: Full match dulu, persentase tertinggi, jumlah cocok terbanyak, kategori terpilih, ID aturan
    candidate_results.sort(
        key=lambda item: (
            0 if item["match_type"] == "full" else 1,
            -item["match_percentage"],
            -item["matched_count"],
            0 if (category_id and item["category_id"] == category_id) else 1,
            item["rule_id"],
        )
    )

    if any(item["match_type"] == "full" for item in candidate_results):
        status = "full_match"
        full_count = sum(1 for item in candidate_results if item["match_type"] == "full")
        summary_message = (
            f"Ditemukan {full_count} aturan yang terpenuhi penuh dan {len(candidate_results)} total "
            f"kemungkinan penyebab berdasarkan pencocokan Forward Chaining."
        )
    elif candidate_results:
        status = "partial_match"
        summary_message = (
            f"Ditemukan {len(candidate_results)} aturan yang terpenuhi sebagian (minimal {int(MIN_PARTIAL_MATCH_PERCENT)}% kondisi cocok). "
            "Periksa gejala tambahan pada masing-masing aturan untuk memastikan penyebab utama."
        )
    else:
        status = "no_match"
        inference_trace.append(
            f"Langkah Akhir: Tidak ada aturan pada basis pengetahuan yang mencapai ambang batas kecocokan {int(MIN_PARTIAL_MATCH_PERCENT)}%."
        )
        summary_message = (
            "Belum ada aturan dalam basis pengetahuan yang cukup cocok dengan kombinasi gejala yang dipilih. "
            "Tambahkan gejala lain yang paling mendekati kondisi perangkat Anda atau periksa halaman Alat Bantu Diagnosis."
        )

    return {
        "status": status,
        "category_id": category_id,
        "selected_symptoms": selected_summary,
        "unknown_symptoms": unknown_symptoms,
        "matched_rules": candidate_results,
        "inference_trace": inference_trace,
        "formula_explanation": FORMULA_EXPLANATION,
        "summary_message": summary_message,
    }
