"""Repositori SQLite untuk riwayat diagnosis FixIt.

Semua query menggunakan parameterized SQL (? placeholders) untuk mencegah SQL injection.
Struktur abstraksi DiagnosisRepository disiapkan agar dapat diganti dengan implementasi
PostgreSQL (Supabase) tanpa mengubah router API maupun mesin inferensi.
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import uuid
from abc import ABC, abstractmethod
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

_logger = logging.getLogger("fixit.database")
_warned_ephemeral_vercel = False


class DiagnosisRepository(ABC):
    """Kontrak abstrak repositori riwayat diagnosis (SQLite / Supabase PostgreSQL)."""

    @abstractmethod
    def save_diagnosis(self, category_id: str | None, result: dict[str, Any]) -> dict[str, Any]:
        raise NotImplementedError

    @abstractmethod
    def list_history(self, limit: int = 30) -> list[dict[str, Any]]:
        raise NotImplementedError

    @abstractmethod
    def get_history_by_id(self, record_id: str) -> dict[str, Any] | None:
        raise NotImplementedError

    @abstractmethod
    def delete_history_by_id(self, record_id: str) -> bool:
        raise NotImplementedError


class SQLiteDiagnosisRepository(DiagnosisRepository):
    """Implementasi SQLite untuk pengembangan dan penggunaan lokal Windows."""

    def __init__(self, db_path: Path) -> None:
        global _warned_ephemeral_vercel
        self.db_path = db_path
        if os.getenv("VERCEL") == "1" and not _warned_ephemeral_vercel:
            _warned_ephemeral_vercel = True
            _logger.warning(
                "FixIt berjalan di Vercel dengan SQLite (%s) yang bersifat sementara (/tmp). "
                "Hubungkan DATABASE_URL ke Supabase PostgreSQL untuk penyimpanan riwayat permanen.",
                db_path,
            )
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS diagnosis_history (
                    id TEXT PRIMARY KEY,
                    category_id TEXT NULL,
                    source_type TEXT NOT NULL DEFAULT 'manual',
                    status TEXT NOT NULL,
                    selected_symptoms_json TEXT NOT NULL,
                    unknown_symptoms_json TEXT NOT NULL,
                    matched_rules_json TEXT NOT NULL,
                    inference_trace_json TEXT NOT NULL,
                    evidence_json TEXT NOT NULL DEFAULT '[]',
                    unsupported_sensors_json TEXT NOT NULL DEFAULT '[]',
                    telemetry_snapshot_json TEXT NULL,
                    summary_message TEXT NOT NULL,
                    top_conclusion TEXT NULL,
                    highest_match_pct REAL NOT NULL DEFAULT 0.0,
                    created_at TEXT NOT NULL
                );
                """
            )
            existing_cols = {
                row["name"]
                for row in conn.execute("PRAGMA table_info(diagnosis_history);").fetchall()
            }
            migrations = (
                ("source_type", "TEXT NOT NULL DEFAULT 'manual'"),
                ("evidence_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("unsupported_sensors_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("telemetry_snapshot_json", "TEXT NULL"),
            )
            for col_name, col_def in migrations:
                if col_name not in existing_cols:
                    conn.execute(f"ALTER TABLE diagnosis_history ADD COLUMN {col_name} {col_def};")

            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_diagnosis_history_created_at
                ON diagnosis_history (created_at DESC);
                """
            )
            conn.commit()

    def save_diagnosis(
        self,
        category_id: str | None,
        result: dict[str, Any],
        source_type: str = "manual",
        telemetry_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        record_id = str(result.get("diagnosis_id") or uuid.uuid4())
        created_at = str(result.get("timestamp") or datetime.now(timezone.utc).isoformat())
        matched_rules = result.get("matched_rules", [])
        top_rule = matched_rules[0] if matched_rules else None
        top_conclusion = top_rule["title"] if top_rule else None
        highest_match_pct = float(top_rule["match_percentage"]) if top_rule else 0.0

        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO diagnosis_history (
                    id,
                    category_id,
                    source_type,
                    status,
                    selected_symptoms_json,
                    unknown_symptoms_json,
                    matched_rules_json,
                    inference_trace_json,
                    evidence_json,
                    unsupported_sensors_json,
                    telemetry_snapshot_json,
                    summary_message,
                    top_conclusion,
                    highest_match_pct,
                    created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    record_id,
                    category_id,
                    source_type,
                    result.get("status", "no_match"),
                    json.dumps(result.get("selected_symptoms", []), ensure_ascii=False),
                    json.dumps(result.get("unknown_symptoms", []), ensure_ascii=False),
                    json.dumps(matched_rules, ensure_ascii=False),
                    json.dumps(result.get("inference_trace", []), ensure_ascii=False),
                    json.dumps(result.get("evidence", []), ensure_ascii=False),
                    json.dumps(result.get("unsupported_sensors", []), ensure_ascii=False),
                    json.dumps(telemetry_snapshot, ensure_ascii=False)
                    if telemetry_snapshot is not None
                    else None,
                    result.get("summary_message", ""),
                    top_conclusion,
                    highest_match_pct,
                    created_at,
                ),
            )
            conn.commit()

        return {
            "id": record_id,
            "created_at": created_at,
            "top_conclusion": top_conclusion,
            "highest_match_pct": highest_match_pct,
        }

    def list_history(self, limit: int = 30) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 100))
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    id,
                    category_id,
                    source_type,
                    status,
                    selected_symptoms_json,
                    matched_rules_json,
                    summary_message,
                    top_conclusion,
                    highest_match_pct,
                    created_at
                FROM diagnosis_history
                ORDER BY created_at DESC
                LIMIT ?;
                """,
                (safe_limit,),
            ).fetchall()

        records: list[dict[str, Any]] = []
        for row in rows:
            selected_symptoms = json.loads(row["selected_symptoms_json"])
            matched_rules = json.loads(row["matched_rules_json"])
            records.append(
                {
                    "id": row["id"],
                    "category_id": row["category_id"],
                    "source_type": row["source_type"] or "manual",
                    "status": row["status"],
                    "symptom_count": len(selected_symptoms),
                    "selected_symptoms": selected_symptoms,
                    "matched_rule_count": len(matched_rules),
                    "matched_rule_ids": [r["rule_id"] for r in matched_rules],
                    "top_conclusion": row["top_conclusion"],
                    "highest_match_pct": row["highest_match_pct"],
                    "summary_message": row["summary_message"],
                    "created_at": row["created_at"],
                }
            )
        return records

    def get_history_by_id(self, record_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT
                    id,
                    category_id,
                    source_type,
                    status,
                    selected_symptoms_json,
                    unknown_symptoms_json,
                    matched_rules_json,
                    inference_trace_json,
                    evidence_json,
                    unsupported_sensors_json,
                    telemetry_snapshot_json,
                    summary_message,
                    top_conclusion,
                    highest_match_pct,
                    created_at
                FROM diagnosis_history
                WHERE id = ?;
                """,
                (record_id,),
            ).fetchone()

        if row is None:
            return None

        return {
            "id": row["id"],
            "category_id": row["category_id"],
            "source_type": row["source_type"] or "manual",
            "status": row["status"],
            "selected_symptoms": json.loads(row["selected_symptoms_json"]),
            "unknown_symptoms": json.loads(row["unknown_symptoms_json"]),
            "matched_rules": json.loads(row["matched_rules_json"]),
            "inference_trace": json.loads(row["inference_trace_json"]),
            "evidence": json.loads(row["evidence_json"] or "[]"),
            "unsupported_sensors": json.loads(row["unsupported_sensors_json"] or "[]"),
            "telemetry_snapshot": (
                json.loads(row["telemetry_snapshot_json"])
                if row["telemetry_snapshot_json"]
                else None
            ),
            "summary_message": row["summary_message"],
            "top_conclusion": row["top_conclusion"],
            "highest_match_pct": row["highest_match_pct"],
            "created_at": row["created_at"],
        }

    def delete_history_by_id(self, record_id: str) -> bool:
        with self._connect() as conn:
            cursor = conn.execute(
                "DELETE FROM diagnosis_history WHERE id = ?;",
                (record_id,),
            )
            conn.commit()
            return cursor.rowcount > 0
