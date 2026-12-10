"""Antrean & persistensi diagnosis lokal SQLite untuk FixIt Diagnostic Agent.

Setiap hasil diagnosis lokal (Forward Chaining) disimpan terlebih dahulu ke SQLite
sebelum dikirim ke backend cloud. Diagnosis yang belum tersinkronisasi tidak akan
pernah dihapus secara otomatis dan akan dicoba ulang dengan exponential backoff.
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

from agent.credentials import default_agent_data_dir

VALID_SYNC_STATUSES = {"pending", "syncing", "synced", "failed"}
BASE_RETRY_BACKOFF_SECONDS = 5
MAX_RETRY_BACKOFF_SECONDS = 300


def compute_backoff_seconds(retry_count: int) -> int:
    """Menghitung jeda exponential backoff yang dibatasi agar aman untuk latar belakang."""
    exponent = max(0, int(retry_count) - 1)
    return min(MAX_RETRY_BACKOFF_SECONDS, BASE_RETRY_BACKOFF_SECONDS * (2**exponent))


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class LocalDiagnosisStore:
    """Repositori SQLite lokal untuk antrean sinkronisasi diagnosis Agent."""

    def __init__(self, db_path: Path | None = None) -> None:
        self.db_path = db_path or (default_agent_data_dir() / "agent_sync.db")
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
                CREATE TABLE IF NOT EXISTS local_diagnoses (
                    diagnosis_id TEXT PRIMARY KEY,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    payload_json TEXT NOT NULL,
                    sync_status TEXT NOT NULL DEFAULT 'pending',
                    retry_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT NULL,
                    next_retry_at TEXT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    synced_at TEXT NULL
                );
                """
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_local_diagnoses_status_retry
                ON local_diagnoses (sync_status, next_retry_at, created_at);
                """
            )
            # Pulihkan status 'syncing' yang terputus akibat proses mati mendadak
            now_iso = _utc_now().isoformat()
            conn.execute(
                """
                UPDATE local_diagnoses
                SET sync_status = 'pending', updated_at = ?
                WHERE sync_status = 'syncing';
                """,
                (now_iso,),
            )

    def save_diagnosis(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Menyimpan hasil diagnosis baru ke penyimpanan lokal sebagai 'pending'."""
        diagnosis_id = str(payload.get("diagnosis_id") or uuid.uuid4())
        idempotency_key = str(payload.get("idempotency_key") or diagnosis_id)
        now_iso = _utc_now().isoformat()
        created_at = str(payload.get("timestamp") or now_iso)
        serialized = json.dumps(payload, ensure_ascii=False)

        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO local_diagnoses (
                    diagnosis_id,
                    idempotency_key,
                    payload_json,
                    sync_status,
                    retry_count,
                    last_error,
                    next_retry_at,
                    created_at,
                    updated_at,
                    synced_at
                ) VALUES (?, ?, ?, 'pending', 0, NULL, ?, ?, ?, NULL)
                ON CONFLICT(diagnosis_id) DO NOTHING;
                """,
                (diagnosis_id, idempotency_key, serialized, now_iso, created_at, now_iso),
            )

        return self.get_diagnosis(diagnosis_id) or {
            "diagnosis_id": diagnosis_id,
            "idempotency_key": idempotency_key,
            "sync_status": "pending",
            "retry_count": 0,
            "created_at": created_at,
        }

    def get_diagnosis(self, diagnosis_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM local_diagnoses WHERE diagnosis_id = ?;",
                (diagnosis_id,),
            ).fetchone()
        return self._row_to_dict(row) if row else None

    def list_diagnoses(self, limit: int = 50, sync_status: str | None = None) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 200))
        with self._connect() as conn:
            if sync_status and sync_status in VALID_SYNC_STATUSES:
                rows = conn.execute(
                    """
                    SELECT * FROM local_diagnoses
                    WHERE sync_status = ?
                    ORDER BY created_at DESC
                    LIMIT ?;
                    """,
                    (sync_status, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM local_diagnoses
                    ORDER BY created_at DESC
                    LIMIT ?;
                    """,
                    (safe_limit,),
                ).fetchall()
        return [self._row_to_dict(row) for row in rows]

    def claim_due_for_sync(
        self,
        limit: int = 10,
        force_retry_failed: bool = False,
    ) -> list[dict[str, Any]]:
        """Mengambil antrean diagnosis yang siap dikirim dan menandainya 'syncing'."""
        safe_limit = max(1, min(int(limit), 50))
        now_iso = _utc_now().isoformat()

        with self._connect() as conn:
            if force_retry_failed:
                rows = conn.execute(
                    """
                    SELECT * FROM local_diagnoses
                    WHERE sync_status IN ('pending', 'failed')
                    ORDER BY created_at ASC
                    LIMIT ?;
                    """,
                    (safe_limit,),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM local_diagnoses
                    WHERE sync_status IN ('pending', 'failed')
                      AND (next_retry_at IS NULL OR next_retry_at <= ?)
                    ORDER BY created_at ASC
                    LIMIT ?;
                    """,
                    (now_iso, safe_limit),
                ).fetchall()

            claimed: list[dict[str, Any]] = []
            for row in rows:
                cursor = conn.execute(
                    """
                    UPDATE local_diagnoses
                    SET sync_status = 'syncing', updated_at = ?
                    WHERE diagnosis_id = ? AND sync_status IN ('pending', 'failed');
                    """,
                    (now_iso, row["diagnosis_id"]),
                )
                if cursor.rowcount > 0:
                    item = self._row_to_dict(row)
                    item["sync_status"] = "syncing"
                    claimed.append(item)
            return claimed

    def mark_synced(self, diagnosis_id: str, server_synced_at: str | None = None) -> None:
        now_iso = _utc_now().isoformat()
        synced_iso = server_synced_at or now_iso
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE local_diagnoses
                SET sync_status = 'synced',
                    last_error = NULL,
                    next_retry_at = NULL,
                    synced_at = ?,
                    updated_at = ?
                WHERE diagnosis_id = ?;
                """,
                (synced_iso, now_iso, diagnosis_id),
            )

    def mark_failed(self, diagnosis_id: str, error_message: str) -> dict[str, Any]:
        """Menandai percobaan sinkronisasi gagal tanpa pernah menghapus data lokal."""
        now = _utc_now()
        now_iso = now.isoformat()
        safe_error = str(error_message).strip()[:500] or "Sinkronisasi cloud gagal."

        with self._connect() as conn:
            row = conn.execute(
                "SELECT retry_count FROM local_diagnoses WHERE diagnosis_id = ?;",
                (diagnosis_id,),
            ).fetchone()
            prev_retries = int(row["retry_count"]) if row else 0
            new_retries = prev_retries + 1
            backoff_sec = compute_backoff_seconds(new_retries)
            next_retry = (now + timedelta(seconds=backoff_sec)).isoformat()
            conn.execute(
                """
                UPDATE local_diagnoses
                SET sync_status = 'failed',
                    retry_count = ?,
                    last_error = ?,
                    next_retry_at = ?,
                    updated_at = ?
                WHERE diagnosis_id = ?;
                """,
                (new_retries, safe_error, next_retry, now_iso, diagnosis_id),
            )

        return {
            "diagnosis_id": diagnosis_id,
            "sync_status": "failed",
            "retry_count": new_retries,
            "last_error": safe_error,
            "next_retry_at": next_retry,
            "backoff_seconds": backoff_sec,
        }

    def get_sync_summary(self) -> dict[str, Any]:
        with self._connect() as conn:
            counts_rows = conn.execute(
                """
                SELECT sync_status, COUNT(*) AS total
                FROM local_diagnoses
                GROUP BY sync_status;
                """
            ).fetchall()
            last_row = conn.execute(
                """
                SELECT synced_at FROM local_diagnoses
                WHERE sync_status = 'synced'
                ORDER BY synced_at DESC
                LIMIT 1;
                """
            ).fetchone()

        counts = {"pending": 0, "syncing": 0, "synced": 0, "failed": 0}
        for row in counts_rows:
            status = row["sync_status"]
            if status in counts:
                counts[status] = int(row["total"])

        return {
            "total": sum(counts.values()),
            "pending": counts["pending"],
            "syncing": counts["syncing"],
            "synced": counts["synced"],
            "failed": counts["failed"],
            "unsynced_total": counts["pending"] + counts["syncing"] + counts["failed"],
            "last_synced_at": last_row["synced_at"] if last_row else None,
        }

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "diagnosis_id": row["diagnosis_id"],
            "idempotency_key": row["idempotency_key"],
            "payload": json.loads(row["payload_json"]),
            "sync_status": row["sync_status"],
            "retry_count": int(row["retry_count"]),
            "last_error": row["last_error"],
            "next_retry_at": row["next_retry_at"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "synced_at": row["synced_at"],
        }
