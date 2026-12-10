"""Repositori Cloud Sync FixIt (Users, Devices, Pairing Codes, & Pre-Diagnosed Records).

Seluruh query SQL menggunakan parameter binding (? placeholders) untuk mencegah SQL injection
dan selalu menegakkan validasi kepemilikan (ownership) sisi server pada user_id / device_id.
"""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
from typing import Any, Iterator
import uuid

from backend.app.auth import (
    PAIRING_CODE_TTL_MINUTES,
    USER_SESSION_TTL_HOURS,
    generate_device_token,
    generate_pairing_code,
    generate_user_session_token,
    hash_password,
    hash_token,
    verify_password,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class SQLiteCloudSyncRepository:
    """Implementasi SQLite untuk akun pengguna, perangkat terpasang, dan diagnosis cloud."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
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
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    email TEXT NOT NULL UNIQUE,
                    display_name TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'user',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS user_sessions (
                    token_hash TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    expires_at TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS devices (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    device_name TEXT NOT NULL,
                    os_family TEXT NOT NULL DEFAULT 'windows',
                    os_name TEXT NOT NULL,
                    os_version TEXT NOT NULL DEFAULT '',
                    architecture TEXT NOT NULL DEFAULT 'AMD64',
                    hostname TEXT NOT NULL DEFAULT 'unknown-host',
                    agent_version TEXT NOT NULL DEFAULT '1.1.0',
                    device_token_hash TEXT NOT NULL UNIQUE,
                    status TEXT NOT NULL DEFAULT 'active',
                    paired_at TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL,
                    last_sync_at TEXT NULL,
                    revoked_at TEXT NULL
                );

                CREATE TABLE IF NOT EXISTS device_pairing_codes (
                    code_hash TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    device_label TEXT NULL,
                    expires_at TEXT NOT NULL,
                    used_at TEXT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS diagnoses (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
                    idempotency_key TEXT NOT NULL,
                    category_id TEXT NULL,
                    source_type TEXT NOT NULL DEFAULT 'local_agent',
                    status TEXT NOT NULL,
                    agent_version TEXT NULL,
                    knowledge_base_version TEXT NULL,
                    collected_facts_json TEXT NOT NULL DEFAULT '[]',
                    evidence_json TEXT NOT NULL DEFAULT '[]',
                    unsupported_sensors_json TEXT NOT NULL DEFAULT '[]',
                    telemetry_snapshot_json TEXT NULL,
                    inference_trace_json TEXT NOT NULL DEFAULT '[]',
                    summary_message TEXT NOT NULL,
                    top_conclusion TEXT NULL,
                    highest_match_pct REAL NOT NULL DEFAULT 0.0,
                    diagnosed_at TEXT NOT NULL,
                    synced_at TEXT NOT NULL,
                    UNIQUE(device_id, idempotency_key)
                );

                CREATE TABLE IF NOT EXISTS diagnosis_symptoms (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    diagnosis_id TEXT NOT NULL REFERENCES diagnoses(id) ON DELETE CASCADE,
                    symptom_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    description TEXT NULL,
                    is_unknown INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS diagnosis_results (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    diagnosis_id TEXT NOT NULL REFERENCES diagnoses(id) ON DELETE CASCADE,
                    rule_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    category_id TEXT NOT NULL,
                    category_name TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    match_type TEXT NOT NULL,
                    match_label TEXT NOT NULL,
                    match_percentage REAL NOT NULL,
                    matched_count INTEGER NOT NULL,
                    total_conditions INTEGER NOT NULL,
                    matched_symptoms_json TEXT NOT NULL DEFAULT '[]',
                    missing_symptoms_json TEXT NOT NULL DEFAULT '[]',
                    conclusion TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    solutions_json TEXT NOT NULL DEFAULT '[]',
                    derived_fact TEXT NOT NULL,
                    rank_order INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
                CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id, paired_at DESC);
                CREATE INDEX IF NOT EXISTS idx_diagnoses_user_time ON diagnoses(user_id, diagnosed_at DESC);
                CREATE INDEX IF NOT EXISTS idx_diagnoses_device_time ON diagnoses(device_id, diagnosed_at DESC);
                CREATE INDEX IF NOT EXISTS idx_diag_symptoms_diag ON diagnosis_symptoms(diagnosis_id);
                CREATE INDEX IF NOT EXISTS idx_diag_results_diag ON diagnosis_results(diagnosis_id, rank_order ASC);
                """
            )

    # --- Users & Sessions ---

    def register_user(self, email: str, password: str, display_name: str) -> dict[str, Any]:
        clean_email = email.strip().lower()
        clean_name = display_name.strip() or clean_email.split("@")[0]
        user_id = str(uuid.uuid4())
        now_iso = _utc_now().isoformat()
        pw_hash = hash_password(password)

        with self._connect() as conn:
            existing = conn.execute(
                "SELECT id FROM users WHERE email = ?;",
                (clean_email,),
            ).fetchone()
            if existing is not None:
                raise ValueError("Email sudah terdaftar.")
            conn.execute(
                """
                INSERT INTO users (id, email, display_name, password_hash, role, created_at)
                VALUES (?, ?, ?, ?, 'user', ?);
                """,
                (user_id, clean_email, clean_name, pw_hash, now_iso),
            )
            token, expires_at = self._issue_user_session_tx(conn, user_id)

        return {
            "user": {
                "id": user_id,
                "email": clean_email,
                "display_name": clean_name,
                "role": "user",
                "created_at": now_iso,
            },
            "access_token": token,
            "expires_at": expires_at,
        }

    def login_user(self, email: str, password: str) -> dict[str, Any] | None:
        clean_email = email.strip().lower()
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id, email, display_name, password_hash, role, created_at
                FROM users WHERE email = ?;
                """,
                (clean_email,),
            ).fetchone()
            if row is None or not verify_password(password, row["password_hash"]):
                return None
            token, expires_at = self._issue_user_session_tx(conn, row["id"])

        return {
            "user": {
                "id": row["id"],
                "email": row["email"],
                "display_name": row["display_name"],
                "role": row["role"],
                "created_at": row["created_at"],
            },
            "access_token": token,
            "expires_at": expires_at,
        }

    def _issue_user_session_tx(self, conn: sqlite3.Connection, user_id: str) -> tuple[str, str]:
        raw_token = generate_user_session_token()
        token_hash = hash_token(raw_token)
        now = _utc_now()
        expires_at = (now + timedelta(hours=USER_SESSION_TTL_HOURS)).isoformat()
        conn.execute(
            """
            INSERT INTO user_sessions (token_hash, user_id, expires_at, created_at)
            VALUES (?, ?, ?, ?);
            """,
            (token_hash, user_id, expires_at, now.isoformat()),
        )
        return raw_token, expires_at

    def get_user_by_token(self, raw_token: str | None) -> dict[str, Any] | None:
        if not raw_token:
            return None
        token_hash = hash_token(raw_token)
        now_iso = _utc_now().isoformat()
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT u.id, u.email, u.display_name, u.role, u.created_at, s.expires_at
                FROM user_sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ?;
                """,
                (token_hash,),
            ).fetchone()
            if row is None:
                return None
            if row["expires_at"] <= now_iso:
                conn.execute("DELETE FROM user_sessions WHERE token_hash = ?;", (token_hash,))
                return None
        return {
            "id": row["id"],
            "email": row["email"],
            "display_name": row["display_name"],
            "role": row["role"],
            "created_at": row["created_at"],
        }

    def revoke_user_token(self, raw_token: str | None) -> bool:
        if not raw_token:
            return False
        token_hash = hash_token(raw_token)
        with self._connect() as conn:
            cursor = conn.execute(
                "DELETE FROM user_sessions WHERE token_hash = ?;",
                (token_hash,),
            )
            return cursor.rowcount > 0

    # --- Device Pairing & Management ---

    def create_pairing_code(
        self,
        user_id: str,
        device_label: str | None = None,
    ) -> dict[str, Any]:
        raw_code = generate_pairing_code()
        code_hash = hash_token(raw_code)
        now = _utc_now()
        expires_at = (now + timedelta(minutes=PAIRING_CODE_TTL_MINUTES)).isoformat()

        with self._connect() as conn:
            # Bersihkan kode yang sudah kedaluwarsa milik user ini
            conn.execute(
                "DELETE FROM device_pairing_codes WHERE user_id = ? AND expires_at <= ?;",
                (user_id, now.isoformat()),
            )
            conn.execute(
                """
                INSERT INTO device_pairing_codes (code_hash, user_id, device_label, expires_at, used_at, created_at)
                VALUES (?, ?, ?, ?, NULL, ?);
                """,
                (code_hash, user_id, device_label, expires_at, now.isoformat()),
            )

        return {
            "pairing_code": raw_code,
            "expires_at": expires_at,
            "expires_in_seconds": PAIRING_CODE_TTL_MINUTES * 60,
            "device_label": device_label,
        }

    def pair_device_with_code(
        self,
        pairing_code: str,
        device_payload: dict[str, Any],
    ) -> dict[str, Any] | None:
        clean_code = pairing_code.strip().upper()
        code_hash = hash_token(clean_code)
        now = _utc_now()
        now_iso = now.isoformat()

        with self._connect() as conn:
            code_row = conn.execute(
                """
                SELECT pc.code_hash, pc.user_id, pc.device_label, pc.expires_at, pc.used_at,
                       u.email, u.display_name
                FROM device_pairing_codes pc
                JOIN users u ON u.id = pc.user_id
                WHERE pc.code_hash = ?;
                """,
                (code_hash,),
            ).fetchone()
            if code_row is None:
                return None
            if code_row["used_at"] is not None or code_row["expires_at"] <= now_iso:
                return None

            cursor = conn.execute(
                """
                UPDATE device_pairing_codes
                SET used_at = ?
                WHERE code_hash = ? AND used_at IS NULL;
                """,
                (now_iso, code_hash),
            )
            if cursor.rowcount == 0:
                return None

            device_id = str(uuid.uuid4())
            raw_device_token = generate_device_token()
            token_hash = hash_token(raw_device_token)
            device_name = (
                str(device_payload.get("device_name") or "").strip()
                or code_row["device_label"]
                or str(device_payload.get("hostname") or "FixIt Windows PC")
            )[:120]

            conn.execute(
                """
                INSERT INTO devices (
                    id, user_id, device_name, os_family, os_name, os_version,
                    architecture, hostname, agent_version, device_token_hash,
                    status, paired_at, last_seen_at, last_sync_at, revoked_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, NULL);
                """,
                (
                    device_id,
                    code_row["user_id"],
                    device_name,
                    str(device_payload.get("os_family") or "windows")[:32],
                    str(device_payload.get("os_name") or "Windows")[:120],
                    str(device_payload.get("os_version") or "")[:120],
                    str(device_payload.get("architecture") or "AMD64")[:32],
                    str(device_payload.get("hostname") or "unknown-host")[:120],
                    str(device_payload.get("agent_version") or "1.1.0")[:32],
                    token_hash,
                    now_iso,
                    now_iso,
                ),
            )

        return {
            "device_id": device_id,
            "device_token": raw_device_token,
            "device_name": device_name,
            "user_id": code_row["user_id"],
            "user_email": code_row["email"],
            "user_display_name": code_row["display_name"],
            "paired_at": now_iso,
        }

    def get_device_by_token(self, raw_token: str | None) -> dict[str, Any] | None:
        if not raw_token:
            return None
        token_hash = hash_token(raw_token)
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT * FROM devices
                WHERE device_token_hash = ? AND revoked_at IS NULL AND status = 'active';
                """,
                (token_hash,),
            ).fetchone()
            if row is None:
                return None
            return self._device_row_to_dict(row)

    def update_device_registration(
        self,
        owner_user_id: str,
        device_id: str,
        updates: dict[str, Any],
    ) -> dict[str, Any] | None:
        now_iso = _utc_now().isoformat()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL;",
                (device_id, owner_user_id),
            ).fetchone()
            if row is None:
                return None

            device_name = str(updates.get("device_name") or row["device_name"]).strip()[:120]
            agent_version = str(updates.get("agent_version") or row["agent_version"]).strip()[:32]
            os_name = str(updates.get("os_name") or row["os_name"]).strip()[:120]
            os_version = str(updates.get("os_version") or row["os_version"]).strip()[:120]
            hostname = str(updates.get("hostname") or row["hostname"]).strip()[:120]

            conn.execute(
                """
                UPDATE devices
                SET device_name = ?, agent_version = ?, os_name = ?, os_version = ?,
                    hostname = ?, last_seen_at = ?
                WHERE id = ? AND user_id = ?;
                """,
                (
                    device_name,
                    agent_version,
                    os_name,
                    os_version,
                    hostname,
                    now_iso,
                    device_id,
                    owner_user_id,
                ),
            )
            updated = conn.execute("SELECT * FROM devices WHERE id = ?;", (device_id,)).fetchone()
            return self._device_row_to_dict(updated) if updated else None

    def list_user_devices(self, user_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT d.*,
                       (SELECT COUNT(*) FROM diagnoses diag WHERE diag.device_id = d.id) AS diagnoses_count
                FROM devices d
                WHERE d.user_id = ?
                ORDER BY d.paired_at DESC;
                """,
                (user_id,),
            ).fetchall()
        devices: list[dict[str, Any]] = []
        for row in rows:
            item = self._device_row_to_dict(row)
            item["diagnoses_count"] = int(row["diagnoses_count"])
            devices.append(item)
        return devices

    def disconnect_device(
        self,
        device_id: str,
        owner_user_id: str,
    ) -> bool:
        now_iso = _utc_now().isoformat()
        with self._connect() as conn:
            cursor = conn.execute(
                """
                UPDATE devices
                SET status = 'revoked', revoked_at = ?
                WHERE id = ? AND user_id = ? AND revoked_at IS NULL;
                """,
                (now_iso, device_id, owner_user_id),
            )
            return cursor.rowcount > 0

    # --- Synced Diagnoses (No Forward Chaining Executed Here) ---

    def save_synced_diagnosis(
        self,
        device: dict[str, Any],
        payload: dict[str, Any],
        idempotency_key: str,
    ) -> dict[str, Any]:
        """Menyimpan hasil diagnosis yang sudah dijalankan secara lokal di Agent secara idempotent."""
        device_id = device["id"]
        user_id = device["user_id"]
        diagnosis_id = str(payload.get("diagnosis_id") or idempotency_key or uuid.uuid4())
        clean_idem = str(idempotency_key or diagnosis_id)
        now_iso = _utc_now().isoformat()
        diagnosed_at = str(payload.get("diagnosed_at") or payload.get("timestamp") or now_iso)

        with self._connect() as conn:
            existing = conn.execute(
                """
                SELECT * FROM diagnoses
                WHERE (device_id = ? AND idempotency_key = ?) OR id = ?;
                """,
                (device_id, clean_idem, diagnosis_id),
            ).fetchone()
            if existing is not None:
                conn.execute(
                    "UPDATE devices SET last_seen_at = ?, last_sync_at = ? WHERE id = ?;",
                    (now_iso, now_iso, device_id),
                )
                return {
                    "id": existing["id"],
                    "diagnosis_id": existing["id"],
                    "device_id": existing["device_id"],
                    "synced_at": existing["synced_at"],
                    "duplicate": True,
                }

            matched_rules = payload.get("matched_rules") or []
            top_rule = matched_rules[0] if matched_rules else None
            top_conclusion = payload.get("top_conclusion") or (
                top_rule.get("title") if isinstance(top_rule, dict) else None
            )
            highest_match_pct = float(
                payload.get("highest_match_pct")
                if payload.get("highest_match_pct") is not None
                else (top_rule.get("match_percentage", 0.0) if isinstance(top_rule, dict) else 0.0)
            )

            conn.execute(
                """
                INSERT INTO diagnoses (
                    id, user_id, device_id, idempotency_key, category_id, source_type,
                    status, agent_version, knowledge_base_version,
                    collected_facts_json, evidence_json, unsupported_sensors_json,
                    telemetry_snapshot_json, inference_trace_json, summary_message,
                    top_conclusion, highest_match_pct, diagnosed_at, synced_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    diagnosis_id,
                    user_id,
                    device_id,
                    clean_idem,
                    payload.get("category_id"),
                    str(payload.get("source_type") or "local_agent"),
                    str(payload.get("status") or "no_match"),
                    str(payload.get("agent_version") or device.get("agent_version") or "1.1.0"),
                    str(payload.get("knowledge_base_version") or "unknown"),
                    json.dumps(payload.get("collected_facts") or [], ensure_ascii=False),
                    json.dumps(payload.get("evidence") or [], ensure_ascii=False),
                    json.dumps(payload.get("unsupported_sensors") or [], ensure_ascii=False),
                    json.dumps(payload.get("telemetry_snapshot"), ensure_ascii=False)
                    if payload.get("telemetry_snapshot") is not None
                    else None,
                    json.dumps(payload.get("inference_trace") or [], ensure_ascii=False),
                    str(payload.get("summary_message") or ""),
                    top_conclusion,
                    highest_match_pct,
                    diagnosed_at,
                    now_iso,
                ),
            )

            for sym in payload.get("selected_symptoms") or []:
                if isinstance(sym, dict):
                    conn.execute(
                        """
                        INSERT INTO diagnosis_symptoms (diagnosis_id, symptom_id, label, description, is_unknown)
                        VALUES (?, ?, ?, ?, 0);
                        """,
                        (
                            diagnosis_id,
                            str(sym.get("id") or ""),
                            str(sym.get("label") or ""),
                            sym.get("description"),
                        ),
                    )

            for unk in payload.get("unknown_symptoms") or []:
                conn.execute(
                    """
                    INSERT INTO diagnosis_symptoms (diagnosis_id, symptom_id, label, description, is_unknown)
                    VALUES (?, ?, ?, NULL, 1);
                    """,
                    (diagnosis_id, str(unk), str(unk)),
                )

            for idx, rule in enumerate(matched_rules):
                if not isinstance(rule, dict):
                    continue
                conn.execute(
                    """
                    INSERT INTO diagnosis_results (
                        diagnosis_id, rule_id, title, category_id, category_name,
                        severity, match_type, match_label, match_percentage,
                        matched_count, total_conditions, matched_symptoms_json,
                        missing_symptoms_json, conclusion, reason, solutions_json,
                        derived_fact, rank_order
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    (
                        diagnosis_id,
                        str(rule.get("rule_id") or ""),
                        str(rule.get("title") or ""),
                        str(rule.get("category_id") or ""),
                        str(rule.get("category_name") or ""),
                        str(rule.get("severity") or "sedang"),
                        str(rule.get("match_type") or "partial"),
                        str(rule.get("match_label") or "Terpenuhi Sebagian"),
                        float(rule.get("match_percentage") or 0.0),
                        int(rule.get("matched_count") or 0),
                        int(rule.get("total_conditions") or 1),
                        json.dumps(rule.get("matched_symptoms") or [], ensure_ascii=False),
                        json.dumps(rule.get("missing_symptoms") or [], ensure_ascii=False),
                        str(rule.get("conclusion") or ""),
                        str(rule.get("reason") or ""),
                        json.dumps(rule.get("solutions") or [], ensure_ascii=False),
                        str(rule.get("derived_fact") or ""),
                        idx,
                    ),
                )

            conn.execute(
                """
                UPDATE devices
                SET last_seen_at = ?, last_sync_at = ?, agent_version = ?
                WHERE id = ?;
                """,
                (
                    now_iso,
                    now_iso,
                    str(payload.get("agent_version") or device.get("agent_version") or "1.1.0"),
                    device_id,
                ),
            )

        return {
            "id": diagnosis_id,
            "diagnosis_id": diagnosis_id,
            "device_id": device_id,
            "synced_at": now_iso,
            "duplicate": False,
        }

    def list_user_diagnoses(
        self,
        user_id: str,
        device_id: str | None = None,
        limit: int = 30,
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 100))
        with self._connect() as conn:
            if device_id:
                rows = conn.execute(
                    """
                    SELECT diag.*, d.device_name, d.os_name, d.hostname
                    FROM diagnoses diag
                    JOIN devices d ON d.id = diag.device_id
                    WHERE diag.user_id = ? AND diag.device_id = ?
                    ORDER BY diag.diagnosed_at DESC
                    LIMIT ?;
                    """,
                    (user_id, device_id, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT diag.*, d.device_name, d.os_name, d.hostname
                    FROM diagnoses diag
                    JOIN devices d ON d.id = diag.device_id
                    WHERE diag.user_id = ?
                    ORDER BY diag.diagnosed_at DESC
                    LIMIT ?;
                    """,
                    (user_id, safe_limit),
                ).fetchall()

            results: list[dict[str, Any]] = []
            for row in rows:
                sym_rows = conn.execute(
                    """
                    SELECT symptom_id, label, description, is_unknown
                    FROM diagnosis_symptoms
                    WHERE diagnosis_id = ?;
                    """,
                    (row["id"],),
                ).fetchall()
                rule_rows = conn.execute(
                    """
                    SELECT rule_id, match_percentage
                    FROM diagnosis_results
                    WHERE diagnosis_id = ?
                    ORDER BY rank_order ASC;
                    """,
                    (row["id"],),
                ).fetchall()
                selected_symptoms = [
                    {
                        "id": s["symptom_id"],
                        "label": s["label"],
                        "description": s["description"],
                    }
                    for s in sym_rows
                    if not s["is_unknown"]
                ]
                results.append(
                    {
                        "id": row["id"],
                        "device_id": row["device_id"],
                        "device_name": row["device_name"],
                        "device_os_name": row["os_name"],
                        "hostname": row["hostname"],
                        "category_id": row["category_id"],
                        "source_type": row["source_type"],
                        "status": row["status"],
                        "agent_version": row["agent_version"],
                        "knowledge_base_version": row["knowledge_base_version"],
                        "symptom_count": len(selected_symptoms),
                        "selected_symptoms": selected_symptoms,
                        "matched_rule_count": len(rule_rows),
                        "matched_rule_ids": [r["rule_id"] for r in rule_rows],
                        "top_conclusion": row["top_conclusion"],
                        "highest_match_pct": row["highest_match_pct"],
                        "summary_message": row["summary_message"],
                        "diagnosed_at": row["diagnosed_at"],
                        "synced_at": row["synced_at"],
                        "created_at": row["diagnosed_at"],
                    }
                )
        return results

    def get_user_diagnosis(self, user_id: str, diagnosis_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT diag.*, d.device_name, d.os_name, d.os_version, d.hostname
                FROM diagnoses diag
                JOIN devices d ON d.id = diag.device_id
                WHERE diag.id = ? AND diag.user_id = ?;
                """,
                (diagnosis_id, user_id),
            ).fetchone()
            if row is None:
                return None

            sym_rows = conn.execute(
                """
                SELECT symptom_id, label, description, is_unknown
                FROM diagnosis_symptoms
                WHERE diagnosis_id = ?;
                """,
                (diagnosis_id,),
            ).fetchall()

            rule_rows = conn.execute(
                """
                SELECT * FROM diagnosis_results
                WHERE diagnosis_id = ?
                ORDER BY rank_order ASC;
                """,
                (diagnosis_id,),
            ).fetchall()

        selected_symptoms = [
            {
                "id": s["symptom_id"],
                "label": s["label"],
                "description": s["description"],
            }
            for s in sym_rows
            if not s["is_unknown"]
        ]
        unknown_symptoms = [s["symptom_id"] for s in sym_rows if s["is_unknown"]]
        matched_rules = [
            {
                "rule_id": r["rule_id"],
                "title": r["title"],
                "category_id": r["category_id"],
                "category_name": r["category_name"],
                "severity": r["severity"],
                "match_type": r["match_type"],
                "match_label": r["match_label"],
                "match_percentage": float(r["match_percentage"]),
                "matched_count": int(r["matched_count"]),
                "total_conditions": int(r["total_conditions"]),
                "matched_symptoms": json.loads(r["matched_symptoms_json"]),
                "missing_symptoms": json.loads(r["missing_symptoms_json"]),
                "conclusion": r["conclusion"],
                "reason": r["reason"],
                "solutions": json.loads(r["solutions_json"]),
                "derived_fact": r["derived_fact"],
            }
            for r in rule_rows
        ]

        return {
            "id": row["id"],
            "diagnosis_id": row["id"],
            "device_id": row["device_id"],
            "device_name": row["device_name"],
            "device_os_name": row["os_name"],
            "hostname": row["hostname"],
            "category_id": row["category_id"],
            "source_type": row["source_type"],
            "status": row["status"],
            "agent_version": row["agent_version"],
            "knowledge_base_version": row["knowledge_base_version"],
            "selected_symptoms": selected_symptoms,
            "unknown_symptoms": unknown_symptoms,
            "collected_facts": json.loads(row["collected_facts_json"] or "[]"),
            "evidence": json.loads(row["evidence_json"] or "[]"),
            "unsupported_sensors": json.loads(row["unsupported_sensors_json"] or "[]"),
            "telemetry_snapshot": (
                json.loads(row["telemetry_snapshot_json"])
                if row["telemetry_snapshot_json"]
                else None
            ),
            "matched_rules": matched_rules,
            "inference_trace": json.loads(row["inference_trace_json"] or "[]"),
            "formula_explanation": (
                "Tingkat kecocokan dihitung di Agent lokal menggunakan rumus Forward Chaining: "
                "(Jumlah fakta yang memenuhi kondisi aturan / Total kondisi pada aturan) x 100%."
            ),
            "summary_message": row["summary_message"],
            "top_conclusion": row["top_conclusion"],
            "highest_match_pct": float(row["highest_match_pct"]),
            "diagnosed_at": row["diagnosed_at"],
            "synced_at": row["synced_at"],
            "created_at": row["diagnosed_at"],
        }

    def get_sync_status_for_user(self, user_id: str) -> dict[str, Any]:
        devices = self.list_user_devices(user_id)
        active_devices = [d for d in devices if d["status"] == "active"]
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT COUNT(*) AS total_diagnoses, MAX(synced_at) AS last_synced_at
                FROM diagnoses WHERE user_id = ?;
                """,
                (user_id,),
            ).fetchone()
        return {
            "total_devices": len(devices),
            "active_devices": len(active_devices),
            "total_synced_diagnoses": int(row["total_diagnoses"]) if row else 0,
            "last_synced_at": row["last_synced_at"] if row else None,
            "devices": devices,
        }

    @staticmethod
    def _device_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "user_id": row["user_id"],
            "device_name": row["device_name"],
            "os_family": row["os_family"],
            "os_name": row["os_name"],
            "os_version": row["os_version"],
            "architecture": row["architecture"],
            "hostname": row["hostname"],
            "agent_version": row["agent_version"],
            "status": row["status"],
            "paired_at": row["paired_at"],
            "last_seen_at": row["last_seen_at"],
            "last_sync_at": row["last_sync_at"],
            "revoked_at": row["revoked_at"],
        }
