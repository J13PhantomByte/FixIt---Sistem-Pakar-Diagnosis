"""Pengujian end-to-end Diagnosis Lokal + Antrean SQLite + 8 Edge Functions Cloud Workflow."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import secrets
import tempfile
import unittest
import uuid

from agent.credentials import AgentCredentialStore
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis
from agent.fact_processor import build_local_facts
from agent.local_store import LocalDiagnosisStore, compute_backoff_seconds
from agent.sync_client import CloudSyncClient, DeviceConflictError
from agent.version import AGENT_VERSION
from backend.app.knowledge_base.data import KNOWLEDGE_BASE_VERSION


def _sample_high_temp_ram_telemetry() -> dict[str, object]:
    return {
        "collected_at": "2026-12-10T08:00:00+00:00",
        "agent_version": AGENT_VERSION,
        "cpu": {
            "processor_name": "Intel Core i7-12700H",
            "utilization_percent": 91.2,
            "physical_cores": 14,
            "logical_cores": 20,
            "frequency_mhz": 1100.0,
            "temperature_celsius": 93.5,
            "status": "critical",
            "temperature_status": "critical",
        },
        "ram": {
            "total_gb": 16.0,
            "used_gb": 14.8,
            "available_gb": 1.2,
            "utilization_percent": 92.5,
            "status": "critical",
        },
        "storage": {
            "disk_model": "NVMe SSD",
            "mount_point": "C:\\",
            "total_gb": 512.0,
            "used_gb": 300.0,
            "available_gb": 212.0,
            "utilization_percent": 58.6,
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
            "download_kbps": 150.0,
            "status": "normal",
        },
        "system": {
            "os_family": "windows",
            "os_name": "Windows 11 Pro",
            "os_version": "10.0.22631",
            "hostname": "FIXIT-LAB-PC",
            "architecture": "AMD64",
            "uptime_seconds": 3600,
        },
    }


class MockSupabaseEdgeRouter:
    """Mensimulasikan seluruh Supabase Edge Functions (Zero-Config + Pairing + RLS) untuk pengujian E2E lokal."""

    def __init__(self) -> None:
        self.users: dict[str, str] = {"user-a-token": "user-a", "user-b-token": "user-b"}
        self.pairings: dict[str, dict[str, object]] = {}
        self.devices: dict[str, dict[str, object]] = {}
        self.device_credentials: dict[str, dict[str, object]] = {}
        self.device_claim_tokens: dict[str, dict[str, object]] = {}
        self.guest_sessions: dict[str, dict[str, object]] = {}
        self.jobs: dict[str, dict[str, object]] = {}
        self.diagnoses: dict[str, dict[str, object]] = {}
        self.idempotency_index: dict[tuple[str, str], str] = {}

    @staticmethod
    def _hash_secret(raw: str) -> str:
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def create_pairing_code(self, user_jwt: str, device_label: str) -> tuple[int, dict[str, object]]:
        user_id = self.users.get(user_jwt)
        if not user_id:
            return 401, {"detail": "Unauthorized"}
        code = "AB12CD34" if "AB12CD34" not in self.pairings else secrets.token_hex(4).upper()
        self.pairings[self._hash_secret(code)] = {
            "user_id": user_id,
            "device_label": device_label,
            "used": False,
        }
        return 200, {"pairing_code": code, "expires_in_seconds": 600}

    def create_diagnosis_job(
        self,
        user_jwt: str,
        device_id: str,
        category_id: str | None = None,
        requested_symptoms: list[str] | None = None,
    ) -> tuple[int, dict[str, object]]:
        user_id = self.users.get(user_jwt)
        if not user_id:
            return 401, {"detail": "Unauthorized"}
        device = self.devices.get(device_id)
        if not device or device["user_id"] != user_id or device["device_status"] == "revoked":
            return 403, {"detail": "RLS: perangkat bukan milik akun atau sudah dicabut."}
        job_id = str(uuid.uuid4())
        self.jobs[job_id] = {
            "id": job_id,
            "user_id": user_id,
            "device_id": device_id,
            "category_id": category_id,
            "requested_symptoms": requested_symptoms or [],
            "status": "pending",
            "result_id": None,
            "error_code": None,
            "error_message": None,
        }
        return 201, dict(self.jobs[job_id])

    def _authenticate_device(self, auth_header: str | None) -> dict[str, object] | None:
        if not auth_header or not auth_header.startswith("Bearer "):
            return None
        token = auth_header[7:].strip()
        token_hash = self._hash_secret(token)
        cred = self.device_credentials.get(token_hash)
        if not cred or cred.get("revoked_at") is not None:
            return None
        device = self.devices.get(str(cred["device_id"]))
        if not device or device["device_status"] == "revoked":
            return None
        return device

    def _authenticate_guest(self, guest_token: str | None) -> tuple[dict[str, object], dict[str, object] | None] | None:
        if not guest_token or not guest_token.strip().startswith("fxt_guest_"):
            return None
        token_hash = self._hash_secret(guest_token.strip())
        sess = self.guest_sessions.get(token_hash)
        if not sess or sess.get("revoked_at") is not None:
            return None
        device_id = sess.get("device_id")
        if device_id is None:
            return sess, None
        device = self.devices.get(str(device_id))
        if not device or device["device_status"] == "revoked":
            return None
        if device.get("user_id") is not None or device.get("claim_status") == "account_linked":
            return None
        return sess, device

    def handle_http(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: dict[str, object] | None,
        _timeout: float = 15.0,
    ) -> tuple[int, dict[str, object]]:
        auth_header = headers.get("Authorization")
        user_id = (
            self.users.get(auth_header[7:].strip())
            if auth_header and auth_header.startswith("Bearer ")
            else None
        )

        if url.endswith("/functions/v1/create-device-pairing") and method == "POST":
            if not user_id:
                return 401, {"detail": "Unauthorized"}
            return self.create_pairing_code(auth_header[7:].strip(), str((body or {}).get("device_label") or ""))

        if url.endswith("/functions/v1/agent-pair") and method == "POST":
            raw_code = str((body or {}).get("pairing_code") or "").strip().upper()
            code_hash = self._hash_secret(raw_code)
            row = self.pairings.get(code_hash)
            if not row or row["used"]:
                return 401, {"detail": "Kode pairing tidak valid atau sudah digunakan."}
            row["used"] = True
            device_id = str(uuid.uuid4())
            device_token = f"fxt_dev_{secrets.token_urlsafe(24)}"
            token_hash = self._hash_secret(device_token)
            self.devices[device_id] = {
                "id": device_id,
                "user_id": row["user_id"],
                "device_name": (body or {}).get("device_name") or row["device_label"] or "FixIt Windows PC",
                "operating_system": (body or {}).get("operating_system") or "Windows",
                "os_family": (body or {}).get("os_family") or "windows",
                "hostname": (body or {}).get("hostname") or "FIXIT-PC",
                "processor_name": (body or {}).get("processor_name") or "",
                "agent_version": (body or {}).get("agent_version") or AGENT_VERSION,
                "device_status": "active",
                "is_online": True,
            }
            self.device_credentials[token_hash] = {
                "device_id": device_id,
                "revoked_at": None,
            }
            return 200, {
                "device_id": device_id,
                "device_token": device_token,
                "device_name": self.devices[device_id]["device_name"],
                "paired_at": "2026-12-10T08:01:00+00:00",
                "poll_interval_seconds": 2.5,
                "heartbeat_interval_seconds": 20.0,
            }

        if url.endswith("/functions/v1/agent-register-anonymous-device") and method == "POST":
            payload = body or {}
            device_uuid = str(payload.get("device_uuid") or "").strip().lower()
            if not device_uuid:
                return 400, {"detail": "device_uuid tidak valid."}
            for existing in self.devices.values():
                if existing.get("device_uuid") == device_uuid and existing["device_status"] != "revoked":
                    return 409, {"detail": "Perangkat dengan UUID ini sudah terdaftar aktif."}

            device_id = str(uuid.uuid4())
            device_token = f"fxt_dev_{secrets.token_urlsafe(24)}"
            token_hash = self._hash_secret(device_token)
            self.devices[device_id] = {
                "id": device_id,
                "user_id": None,
                "device_uuid": device_uuid,
                "device_name": payload.get("device_name") or payload.get("hostname") or "FixIt Windows PC",
                "operating_system": payload.get("operating_system") or "Windows",
                "os_family": payload.get("os_family") or "windows",
                "hostname": payload.get("hostname") or "FIXIT-PC",
                "processor_name": payload.get("processor_name") or "",
                "agent_version": payload.get("agent_version") or AGENT_VERSION,
                "device_status": "active",
                "claim_status": "unclaimed",
                "is_online": True,
                "latest_telemetry": payload.get("telemetry_snapshot"),
            }
            self.device_credentials[token_hash] = {
                "device_id": device_id,
                "credential_version": 1,
                "revoked_at": None,
            }
            claim_token = None
            if payload.get("issue_claim_token", True):
                claim_token = f"fxt_claim_{secrets.token_urlsafe(24)}"
                self.device_claim_tokens[self._hash_secret(claim_token)] = {
                    "device_id": device_id,
                    "used_at": None,
                }
            return 201, {
                "device_id": device_id,
                "device_uuid": device_uuid,
                "device_token": device_token,
                "credential_version": 1,
                "device_name": self.devices[device_id]["device_name"],
                "claim_status": "unclaimed",
                "claim_token": claim_token,
                "claim_expires_at": "2026-12-10T08:05:00+00:00" if claim_token else None,
                "paired_at": "2026-12-10T08:00:00+00:00",
                "poll_interval_seconds": 2.5,
                "heartbeat_interval_seconds": 20.0,
            }

        if url.endswith("/functions/v1/agent-create-claim-token") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid."}
            for tok in self.device_claim_tokens.values():
                if tok["device_id"] == device["id"] and tok["used_at"] is None:
                    tok["used_at"] = "invalidated"
            claim_token = f"fxt_claim_{secrets.token_urlsafe(24)}"
            self.device_claim_tokens[self._hash_secret(claim_token)] = {
                "device_id": device["id"],
                "used_at": None,
            }
            return 200, {
                "device_id": device["id"],
                "claim_token": claim_token,
                "expires_in_seconds": 300,
                "claim_status": device.get("claim_status", "unclaimed"),
            }

        if url.endswith("/functions/v1/agent-rotate-credential") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device or not auth_header:
                return 401, {"detail": "Token perangkat tidak valid."}
            old_hash = self._hash_secret(auth_header[7:].strip())
            old_cred = self.device_credentials[old_hash]
            old_cred["revoked_at"] = "2026-12-10T08:05:00+00:00"
            next_version = int(old_cred.get("credential_version", 1)) + 1
            new_token = f"fxt_dev_{secrets.token_urlsafe(24)}"
            self.device_credentials[self._hash_secret(new_token)] = {
                "device_id": device["id"],
                "credential_version": next_version,
                "revoked_at": None,
            }
            return 200, {
                "device_id": device["id"],
                "device_token": new_token,
                "credential_version": next_version,
                "rotated_at": "2026-12-10T08:05:00+00:00",
            }

        if url.endswith("/functions/v1/create-scan") and method == "POST":
            payload = body or {}
            dev_id = payload.get("device_id")
            prefer_claim = bool(payload.get("prefer_claim")) or not dev_id
            job_id = str(uuid.uuid4())
            category_id = payload.get("category_id")
            symptoms = payload.get("symptom_ids") or []
            if prefer_claim:
                claim_token = f"fxt_claim_{secrets.token_urlsafe(24)}"
                guest_token = f"fxt_guest_{secrets.token_urlsafe(24)}"
                topic = f"fixit:guest:{job_id}"
                self.guest_sessions[self._hash_secret(guest_token)] = {
                    "id": str(uuid.uuid4()),
                    "device_id": None,
                    "user_id": user_id,
                    "realtime_topic": topic,
                    "revoked_at": None,
                }
                self.jobs[job_id] = {
                    "id": job_id,
                    "user_id": user_id,
                    "device_id": None,
                    "category_id": category_id,
                    "requested_symptoms": symptoms,
                    "status": "waiting_for_agent",
                    "result_id": None,
                    "guest_session_token_hash": self._hash_secret(guest_token),
                }
                self.device_claim_tokens[self._hash_secret(claim_token)] = {
                    "device_id": None,
                    "user_id": user_id,
                    "scan_session_id": job_id,
                    "guest_session_token_hash": self._hash_secret(guest_token),
                    "used_at": None,
                }
                return 201, {
                    "success": True,
                    "data": {
                        "scan_session_id": job_id,
                        "status": "waiting_for_agent",
                        "device_id": None,
                        "claim_token": claim_token,
                        "claim_uri": f"fixit://claim?token={claim_token}",
                        "guest_session_token": None if user_id else guest_token,
                        "realtime_topic": topic,
                        "expires_at": "2027-01-09T08:02:00+00:00",
                    },
                }

            target_device = self.devices.get(str(dev_id))
            if not target_device:
                return 404, {"success": False, "error": {"code": "DEVICE_NOT_FOUND", "message": "Perangkat tidak ditemukan."}}
            self.jobs[job_id] = {
                "id": job_id,
                "user_id": user_id,
                "device_id": dev_id,
                "category_id": category_id,
                "requested_symptoms": symptoms,
                "status": "pending",
                "result_id": None,
            }
            return 201, {
                "success": True,
                "data": {
                    "scan_session_id": job_id,
                    "status": "pending",
                    "device_id": dev_id,
                    "expires_at": "2027-01-09T08:02:00+00:00",
                },
            }

        if url.endswith("/functions/v1/claim-device") and method == "POST":
            payload = body or {}
            raw_claim = str(payload.get("claim_token") or "").strip()
            claim_row = self.device_claim_tokens.get(self._hash_secret(raw_claim))
            if not claim_row or claim_row["used_at"] is not None:
                return 401, {"detail": "Token klaim tidak valid atau sudah digunakan."}

            # Agent Claim Mode (website-issued claim_token -> device_uuid)
            if payload.get("device_uuid"):
                device_uuid = str(payload.get("device_uuid") or "").strip().lower()
                device = next((d for d in self.devices.values() if d.get("device_uuid") == device_uuid), None)
                owner_user_id = claim_row.get("user_id")
                claim_status = "account_linked" if owner_user_id else "guest_claimed"
                if device is None:
                    device_id = str(uuid.uuid4())
                    device = {
                        "id": device_id,
                        "user_id": owner_user_id,
                        "device_uuid": device_uuid,
                        "device_name": payload.get("device_name") or "FixIt Windows PC",
                        "operating_system": "Windows 11",
                        "hostname": "FIXIT-PC",
                        "device_status": "active",
                        "claim_status": claim_status,
                        "is_online": True,
                    }
                    self.devices[device_id] = device
                else:
                    device["claim_status"] = claim_status
                    if owner_user_id:
                        device["user_id"] = owner_user_id
                device_token = f"fxt_dev_{secrets.token_urlsafe(24)}"
                self.device_credentials[self._hash_secret(device_token)] = {
                    "device_id": device["id"],
                    "credential_version": 1,
                    "revoked_at": None,
                }
                claim_row["used_at"] = "2026-12-11T08:02:00+00:00"
                scan_session_id = claim_row.get("scan_session_id")
                gs_hash = claim_row.get("guest_session_token_hash")
                if isinstance(gs_hash, str) and gs_hash in self.guest_sessions:
                    self.guest_sessions[gs_hash]["device_id"] = device["id"]
                scan_job = None
                if isinstance(scan_session_id, str) and scan_session_id in self.jobs:
                    self.jobs[scan_session_id]["device_id"] = device["id"]
                    self.jobs[scan_session_id]["status"] = "claimed"
                    scan_job = dict(self.jobs[scan_session_id])
                return 200, {
                    "success": True,
                    "data": {
                        "mode": "agent_claimed",
                        "device_id": device["id"],
                        "device_token": device_token,
                        "credential_version": 1,
                        "device_name": device["device_name"],
                        "claim_status": claim_status,
                        "scan_session_id": scan_session_id,
                        "scan_job": scan_job,
                    },
                }

            device = self.devices.get(str(claim_row["device_id"]))
            if not device or device["device_status"] == "revoked":
                return 404, {"detail": "Perangkat tidak ditemukan."}

            if user_id:
                claim_row["used_at"] = "2026-12-10T08:02:00+00:00"
                device["user_id"] = user_id
                device["claim_status"] = "account_linked"
                for diag in self.diagnoses.values():
                    if diag["device_id"] == device["id"] and diag["user_id"] is None:
                        diag["user_id"] = user_id
                for job in self.jobs.values():
                    if job["device_id"] == device["id"] and job["user_id"] is None:
                        job["user_id"] = user_id
                return 200, {
                    "mode": "account_linked",
                    "device_id": device["id"],
                    "device_name": device["device_name"],
                    "claim_status": "account_linked",
                }

            if device.get("user_id") is not None or device.get("claim_status") == "account_linked":
                return 403, {"detail": "Perangkat ini sudah tertaut ke sebuah akun."}

            claim_row["used_at"] = "2026-12-10T08:02:00+00:00"
            guest_token = f"fxt_guest_{secrets.token_urlsafe(24)}"
            topic = f"fixit:guest:{secrets.token_hex(8)}"
            self.guest_sessions[self._hash_secret(guest_token)] = {
                "device_id": device["id"],
                "realtime_topic": topic,
                "revoked_at": None,
            }
            device["claim_status"] = "guest_claimed"
            return 200, {
                "mode": "guest_claimed",
                "device_id": device["id"],
                "device_name": device["device_name"],
                "claim_status": "guest_claimed",
                "guest_session_token": guest_token,
                "realtime_topic": topic,
                "expires_at": "2027-01-09T08:02:00+00:00",
            }

        if url.endswith("/functions/v1/guest-device-hub") and method == "POST":
            auth_guest = self._authenticate_guest(headers.get("X-Guest-Session"))
            if not auth_guest:
                return 401, {"detail": "Sesi tamu tidak valid atau sudah berakhir."}
            sess, device = auth_guest
            payload = body or {}
            action = str(payload.get("action") or "status")
            if action == "status":
                dev_jobs = [dict(j) for j in self.jobs.values() if j["device_id"] == device["id"]]
                dev_diags = [dict(d) for d in self.diagnoses.values() if d["device_id"] == device["id"]]
                return 200, {
                    "device": dict(device),
                    "jobs": dev_jobs,
                    "diagnoses": dev_diags,
                    "realtime_topic": sess["realtime_topic"],
                }
            if action == "start_diagnosis":
                job_id = str(uuid.uuid4())
                self.jobs[job_id] = {
                    "id": job_id,
                    "user_id": None,
                    "device_id": device["id"],
                    "category_id": payload.get("category_id"),
                    "requested_symptoms": payload.get("symptom_ids") or [],
                    "status": "pending",
                    "result_id": None,
                }
                return 201, {"job": dict(self.jobs[job_id])}
            if action == "diagnosis_detail":
                diag = self.diagnoses.get(str(payload.get("diagnosis_id") or ""))
                if not diag or diag["device_id"] != device["id"]:
                    return 404, {"detail": "Diagnosis tidak ditemukan untuk perangkat tamu ini."}
                return 200, {"diagnosis": dict(diag)}
            if action == "cancel_job":
                job = self.jobs.get(str(payload.get("job_id") or ""))
                if not job or job["device_id"] != device["id"]:
                    return 404, {"detail": "Job tidak ditemukan."}
                job["status"] = "cancelled"
                return 200, {"cancelled": True, "job": dict(job)}
            if action == "end_guest_session":
                sess["revoked_at"] = "2026-12-10T08:10:00+00:00"
                return 200, {"ended": True, "device_id": device["id"]}
            if action == "revoke_device":
                device["device_status"] = "revoked"
                device["is_online"] = False
                for cred in self.device_credentials.values():
                    if cred["device_id"] == device["id"]:
                        cred["revoked_at"] = "2026-12-10T08:10:00+00:00"
                for gs in self.guest_sessions.values():
                    if gs["device_id"] == device["id"]:
                        gs["revoked_at"] = "2026-12-10T08:10:00+00:00"
                return 200, {"disconnected": True, "revoked": True, "device_id": device["id"]}
            return 400, {"detail": "Aksi tidak dikenal."}

        if url.endswith("/functions/v1/link-device-to-account") and method == "POST":
            if not user_id:
                return 401, {"detail": "Unauthorized"}
            payload = body or {}
            guest_tok = str(payload.get("guest_session_token") or "").strip()
            claim_tok = str(payload.get("claim_token") or "").strip()
            target_device: dict[str, object] | None = None
            if guest_tok:
                auth_guest = self._authenticate_guest(guest_tok)
                if not auth_guest:
                    return 401, {"detail": "Sesi tamu tidak valid."}
                target_device = auth_guest[1]
            elif claim_tok:
                claim_row = self.device_claim_tokens.get(self._hash_secret(claim_tok))
                if not claim_row or claim_row["used_at"] is not None:
                    return 401, {"detail": "Token klaim tidak valid."}
                claim_row["used_at"] = "2026-12-10T08:12:00+00:00"
                target_device = self.devices.get(str(claim_row["device_id"]))
            if not target_device:
                return 400, {"detail": "Token tamu atau klaim wajib disertakan."}
            if target_device.get("user_id") not in {None, user_id}:
                return 403, {"detail": "Perangkat sudah tertaut ke akun lain."}
            target_device["user_id"] = user_id
            target_device["claim_status"] = "account_linked"
            migrated_diags = 0
            for diag in self.diagnoses.values():
                if diag["device_id"] == target_device["id"] and diag["user_id"] is None:
                    diag["user_id"] = user_id
                    migrated_diags += 1
            for job in self.jobs.values():
                if job["device_id"] == target_device["id"] and job["user_id"] is None:
                    job["user_id"] = user_id
            for gs in self.guest_sessions.values():
                if gs["device_id"] == target_device["id"] and gs["revoked_at"] is None:
                    gs["revoked_at"] = "2026-12-10T08:12:00+00:00"
            return 200, {
                "linked": True,
                "device_id": target_device["id"],
                "device_name": target_device["device_name"],
                "migrated_diagnoses_count": migrated_diags,
            }

        if url.endswith("/functions/v1/agent-heartbeat") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
            device["is_online"] = True
            device["device_status"] = "active"
            if (body or {}).get("agent_version"):
                device["agent_version"] = str((body or {})["agent_version"])
            if (body or {}).get("telemetry_snapshot") is not None:
                device["latest_telemetry"] = (body or {})["telemetry_snapshot"]
            return 200, {
                "ok": True,
                "device_id": device["id"],
                "claim_status": device.get("claim_status", "account_linked"),
                "poll_interval_seconds": 2.5,
                "heartbeat_interval_seconds": 20.0,
            }

        if url.endswith("/functions/v1/agent-poll-jobs") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
            device["is_online"] = True
            device["device_status"] = "active"
            for job in self.jobs.values():
                if job["device_id"] == device["id"] and job["status"] == "pending":
                    job["status"] = "claimed"
                    return 200, {"job": dict(job), "poll_interval_seconds": 2.5}
            return 200, {"job": None, "poll_interval_seconds": 2.5}

        if url.endswith("/functions/v1/agent-update-job") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid."}
            payload = body or {}
            job = self.jobs.get(str(payload.get("job_id") or ""))
            if not job or job["device_id"] != device["id"]:
                return 404, {"detail": "Job tidak ditemukan."}
            next_status = str(payload.get("status") or "")
            if next_status not in {"collecting", "uploading", "processing", "running", "failed"}:
                return 400, {"detail": "Transisi status tidak valid."}
            job["status"] = next_status
            if next_status == "failed":
                job["error_code"] = payload.get("error_code")
                job["error_message"] = payload.get("error_message")
            return 200, {"updated": True, "job": dict(job)}

        if url.endswith("/functions/v1/submit-telemetry") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"success": False, "error": {"code": "UNAUTHORIZED", "message": "Token perangkat tidak valid."}}
            payload = body or {}
            if payload.get("consent_granted") is not True:
                return 400, {"success": False, "error": {"code": "CONSENT_REQUIRED", "message": "Persetujuan wajib diberikan."}}
            telemetry = payload.get("telemetry")
            if not isinstance(telemetry, dict):
                return 422, {"success": False, "error": {"code": "INVALID_TELEMETRY", "message": "Data telemetry tidak valid."}}
            idem = headers.get("X-Idempotency-Key") or str(payload.get("idempotency_key") or uuid.uuid4())
            key = (str(device["id"]), idem)
            if key in self.idempotency_index:
                existing_id = self.idempotency_index[key]
                return 200, {
                    "success": True,
                    "data": {
                        "report_id": existing_id,
                        "duplicate": True,
                        "synced_at": "2026-12-11T08:02:00+00:00",
                        "risk_level": self.diagnoses[existing_id].get("risk_level", "unknown"),
                        "matched_rules": self.diagnoses[existing_id].get("matched_rules", []),
                    },
                }

            from backend.app.engine.telemetry_mapper import diagnose_from_telemetry
            report = diagnose_from_telemetry(telemetry)
            diag_id = str(payload.get("diagnosis_id") or report["diagnosis_id"])
            matched_rules = report.get("matched_rules", [])
            full_high_count = sum(
                1 for r in matched_rules if r.get("match_type") == "full" and r.get("severity") == "tinggi"
            )
            crit_ev_count = sum(1 for e in report.get("evidence", []) if e.get("status") == "critical")
            if full_high_count >= 2 or (full_high_count >= 1 and crit_ev_count >= 1):
                risk_level = "kritis"
            elif any(r.get("severity") == "tinggi" for r in matched_rules) or crit_ev_count >= 1:
                risk_level = "tinggi"
            elif matched_rules:
                risk_level = "sedang"
            else:
                risk_level = "rendah"
            scan_session_id = payload.get("scan_session_id")
            if isinstance(scan_session_id, str) and scan_session_id in self.jobs:
                job = self.jobs[scan_session_id]
                if job["device_id"] != device["id"]:
                    return 403, {"success": False, "error": {"code": "JOB_FORBIDDEN", "message": "Job bukan milik perangkat ini."}}
                job["status"] = "completed"
                job["result_id"] = diag_id

            self.idempotency_index[key] = diag_id
            self.diagnoses[diag_id] = {
                "id": diag_id,
                "diagnosis_id": diag_id,
                "user_id": device["user_id"],
                "device_id": device["id"],
                "job_id": scan_session_id,
                "source_type": "telemetry",
                "status": report["status"],
                "risk_level": risk_level,
                "engine_version": "2.0.0-edge",
                "engine_source": "edge_function",
                "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
                "collected_facts": report.get("collected_facts", []),
                "matched_rules": matched_rules,
                "top_conclusion": matched_rules[0]["title"] if matched_rules else None,
            }
            return 201, {
                "success": True,
                "data": {
                    "report_id": diag_id,
                    "scan_session_id": scan_session_id,
                    "duplicate": False,
                    "risk_level": risk_level,
                    "matched_rules": matched_rules,
                    "synced_at": "2026-12-11T08:02:00+00:00",
                },
            }

        if url.endswith("/functions/v1/get-scan-status") and method == "POST":
            scan_id = str((body or {}).get("scan_session_id") or "")
            job = self.jobs.get(scan_id)
            if not job:
                return 404, {"success": False, "error": {"code": "SCAN_NOT_FOUND", "message": "Sesi scan tidak ditemukan."}}
            guest_tok = headers.get("X-Guest-Session")
            authorized = False
            if user_id and job.get("user_id") == user_id:
                authorized = True
            elif guest_tok:
                tok_hash = self._hash_secret(guest_tok.strip())
                if job.get("guest_session_token_hash") == tok_hash and tok_hash in self.guest_sessions:
                    authorized = True
            if not authorized:
                return 403, {"success": False, "error": {"code": "SCAN_FORBIDDEN", "message": "Akses ke status pemindaian ditolak."}}
            device = self.devices.get(str(job["device_id"])) if job.get("device_id") else None
            report = self.diagnoses.get(str(job["result_id"])) if job.get("result_id") else None
            return 200, {
                "success": True,
                "data": {
                    "scan_session": dict(job),
                    "device": dict(device) if device else None,
                    "report": dict(report) if report else None,
                    "server_time": "2026-12-11T08:02:05+00:00",
                },
            }

        if url.endswith("/functions/v1/agent-submit-result") and method == "POST":
            device = self._authenticate_device(auth_header)
            if not device:
                return 401, {"detail": "Token perangkat tidak valid atau telah dicabut."}
            payload = body or {}
            if payload.get("consent_granted") is not True:
                return 400, {"detail": "Persetujuan wajib diberikan."}
            diag_id = str(payload.get("diagnosis_id") or "")
            idem = headers.get("X-Idempotency-Key") or diag_id
            key = (str(device["id"]), idem)
            if key in self.idempotency_index:
                existing_id = self.idempotency_index[key]
                return 200, {
                    "synced": True,
                    "id": existing_id,
                    "diagnosis_id": existing_id,
                    "device_id": device["id"],
                    "job_id": payload.get("job_id"),
                    "synced_at": "2026-12-10T08:02:00+00:00",
                    "duplicate": True,
                }
            job_id = payload.get("job_id")
            if isinstance(job_id, str) and job_id in self.jobs:
                job = self.jobs[job_id]
                if job["device_id"] != device["id"]:
                    return 403, {"detail": "Job bukan milik perangkat ini."}
                job["status"] = "completed"
                job["result_id"] = diag_id

            self.idempotency_index[key] = diag_id
            self.diagnoses[diag_id] = {
                "id": diag_id,
                "user_id": device["user_id"],
                "device_id": device["id"],
                "job_id": job_id,
                "knowledge_base_version": payload.get("knowledge_base_version"),
                "matched_rules": payload.get("matched_rules", []),
            }
            return 201, {
                "synced": True,
                "id": diag_id,
                "diagnosis_id": diag_id,
                "device_id": device["id"],
                "job_id": job_id,
                "synced_at": "2026-12-10T08:02:00+00:00",
                "duplicate": False,
            }

        if url.endswith("/functions/v1/cancel-diagnosis-job") and method == "POST":
            if not user_id:
                return 401, {"detail": "Unauthorized"}
            job_id = str((body or {}).get("job_id") or "")
            job = self.jobs.get(job_id)
            if not job or job["user_id"] != user_id:
                return 404, {"detail": "Job diagnosis tidak ditemukan."}
            if job["status"] not in {"pending", "claimed"}:
                return 409, {"detail": "Job sudah selesai atau dibatalkan."}
            job["status"] = "cancelled"
            return 200, {"cancelled": True, "job": {"id": job_id, "status": "cancelled"}}

        if url.endswith("/functions/v1/agent-disconnect") and method == "POST":
            device = self._authenticate_device(auth_header)
            target_id = str((body or {}).get("device_id") or (device["id"] if device else ""))
            target = self.devices.get(target_id)
            if not target:
                return 404, {"detail": "Perangkat tidak ditemukan."}
            if device and device["id"] != target["id"]:
                return 403, {"detail": "Forbidden"}
            if not device and target["user_id"] != user_id:
                return 404, {"detail": "Perangkat tidak dimiliki akun ini."}

            should_revoke = True if not device else bool((body or {}).get("revoke", False))
            target["is_online"] = False
            if should_revoke:
                target["device_status"] = "revoked"
                for cred in self.device_credentials.values():
                    if cred["device_id"] == target_id:
                        cred["revoked_at"] = "2026-12-10T08:15:00+00:00"
                for gs in self.guest_sessions.values():
                    if gs["device_id"] == target_id:
                        gs["revoked_at"] = "2026-12-10T08:15:00+00:00"
                for ct in self.device_claim_tokens.values():
                    if ct["device_id"] == target_id and ct["used_at"] is None:
                        ct["used_at"] = "2026-12-10T08:15:00+00:00"
            else:
                target["device_status"] = "offline"
            return 200, {"disconnected": True, "revoked": should_revoke, "device_id": target_id}

        return 404, {"detail": "Edge function not found"}


class TestLocalDiagnosisAndSupabaseSync(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._tmp_path = Path(self._tmpdir.name)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_01_fact_processor_preserves_missing_sensors(self) -> None:
        telemetry = _sample_high_temp_ram_telemetry()
        facts = build_local_facts(telemetry, user_symptom_ids=["G08", "INVALID_ID"])
        self.assertIn("T01", facts["fact_ids"])
        self.assertIn("G06", facts["fact_ids"])
        self.assertIn("G02", facts["fact_ids"])
        self.assertIn("G08", facts["fact_ids"])
        self.assertIn("INVALID_ID", facts["rejected_symptoms"])
        self.assertIn("Suhu GPU", facts["unsupported_sensors"])
        self.assertIn("Utilisasi GPU", facts["unsupported_sensors"])
        self.assertIn("Baterai (tidak terdeteksi / PC desktop)", facts["unsupported_sensors"])

    def test_02_local_forward_chaining_produces_versioned_diagnosis_with_job_id(self) -> None:
        telemetry = _sample_high_temp_ram_telemetry()
        diagnosis = run_local_diagnosis(
            telemetry=telemetry,
            user_symptom_ids=["G08", "G07"],
            job_id="job-xyz-1",
            consent_granted=True,
        )
        self.assertEqual(diagnosis["execution_mode"], "local_forward_chaining")
        self.assertEqual(diagnosis["agent_version"], AGENT_VERSION)
        self.assertEqual(diagnosis["knowledge_base_version"], KNOWLEDGE_BASE_VERSION)
        self.assertEqual(diagnosis["job_id"], "job-xyz-1")
        self.assertIn(diagnosis["status"], {"full_match", "partial_match"})
        self.assertGreater(len(diagnosis["matched_rules"]), 0)
        self.assertGreater(diagnosis["highest_match_pct"], 50.0)
        self.assertGreater(len(diagnosis["solutions"]), 0)
        self.assertGreater(len(diagnosis["inference_trace"]), 0)

    def test_03_local_sqlite_queue_exponential_backoff_and_no_auto_delete(self) -> None:
        store = LocalDiagnosisStore(self._tmp_path / "agent_sync.db")
        diag = run_local_diagnosis(_sample_high_temp_ram_telemetry(), user_symptom_ids=["G08"])
        saved = store.save_diagnosis(diag)
        self.assertEqual(saved["sync_status"], "pending")

        claimed = store.claim_due_for_sync(limit=5)
        self.assertEqual(len(claimed), 1)
        self.assertEqual(claimed[0]["sync_status"], "syncing")

        failed_1 = store.mark_failed(diag["diagnosis_id"], "Network unreachable")
        self.assertEqual(failed_1["retry_count"], 1)
        self.assertEqual(failed_1["backoff_seconds"], 5)
        self.assertEqual(compute_backoff_seconds(3), 20)
        self.assertEqual(compute_backoff_seconds(10), 300)

        summary = store.get_sync_summary()
        self.assertEqual(summary["unsynced_total"], 1)
        self.assertEqual(summary["failed"], 1)

        store.mark_synced(diag["diagnosis_id"], "2026-12-10T08:05:00+00:00")
        summary_after = store.get_sync_summary()
        self.assertEqual(summary_after["synced"], 1)
        self.assertEqual(summary_after["unsynced_total"], 0)

    def test_04_credential_store_saves_loads_and_clears_securely(self) -> None:
        sample_creds = {
            "device_id": "dev-123",
            "device_token": "fxt_dev_secret_token",
            "cloud_api_url": "https://demo.supabase.co/functions/v1/",
            "device_name": "Lab Windows PC",
        }
        cred_path = self._tmp_path / "creds" / "credentials.json"
        creds_store = AgentCredentialStore(storage_path=cred_path, use_windows_keyring=False)
        backend = creds_store.save(sample_creds)

        if os.name == "nt":
            self.assertEqual(backend, "windows_dpapi_file")
            raw_on_disk = cred_path.read_text(encoding="utf-8")
            self.assertNotIn("fxt_dev_secret_token", raw_on_disk)
            self.assertNotIn("dev-123", raw_on_disk)
            envelope = json.loads(raw_on_disk)
            self.assertEqual(envelope.get("format"), "windows_dpapi_v1")
            self.assertTrue(envelope.get("ciphertext_b64"))

            loaded = creds_store.load()
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded["device_id"], "dev-123")
            self.assertEqual(loaded["device_token"], "fxt_dev_secret_token")
            self.assertEqual(loaded["cloud_api_url"], "https://demo.supabase.co/functions/v1")

            creds_store.clear()
            self.assertIsNone(creds_store.load())
            self.assertFalse(cred_path.exists())

            # Pastikan Windows Credential Manager juga dapat menyimpan & menghapus tanpa meninggalkan file plaintext
            keyring_path = self._tmp_path / "creds" / "keyring_fallback.json"
            keyring_store = AgentCredentialStore(
                storage_path=keyring_path,
                target_name=f"FixItDiagnosticAgent/Test-{uuid.uuid4()}",
                use_windows_keyring=True,
            )
            try:
                kr_backend = keyring_store.save(sample_creds)
                self.assertIn(kr_backend, {"windows_credential_manager", "windows_dpapi_file"})
                if kr_backend == "windows_credential_manager":
                    self.assertFalse(keyring_path.exists())
                kr_loaded = keyring_store.load()
                self.assertIsNotNone(kr_loaded)
                assert kr_loaded is not None
                self.assertEqual(kr_loaded["device_id"], "dev-123")
                self.assertEqual(kr_loaded["device_token"], "fxt_dev_secret_token")
            finally:
                keyring_store.clear()
                self.assertIsNone(keyring_store.load())
        else:
            self.assertEqual(backend, "restricted_local_file")
            loaded = creds_store.load()
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded["device_id"], "dev-123")
            self.assertEqual(loaded["device_token"], "fxt_dev_secret_token")
            self.assertEqual(loaded["cloud_api_url"], "https://demo.supabase.co/functions/v1")
            dir_mode = cred_path.parent.stat().st_mode & 0o777
            file_mode = cred_path.stat().st_mode & 0o777
            self.assertEqual(dir_mode, 0o700)
            self.assertEqual(file_mode, 0o600)

            creds_store.clear()
            self.assertIsNone(creds_store.load())
            self.assertFalse(cred_path.exists())

    def test_05_full_cloud_job_lifecycle_offline_retry_cancel_and_revocation(self) -> None:
        edge_router = MockSupabaseEdgeRouter()
        status_pc, pc_body = edge_router.create_pairing_code("user-a-token", "Laptop Lab A")
        self.assertEqual(status_pc, 200)
        pairing_code = str(pc_body["pairing_code"])

        store = LocalDiagnosisStore(self._tmp_path / "agent_e2e.db")
        cred_store = AgentCredentialStore(
            storage_path=self._tmp_path / "creds_e2e.json",
            use_windows_keyring=False,
        )
        network_online = {"value": True}

        def edge_transport(
            url: str,
            method: str,
            headers: dict[str, str],
            body: dict[str, object] | None,
            _timeout: float,
        ) -> tuple[int, dict[str, object]]:
            if not network_online["value"]:
                raise ConnectionError("Simulated offline PC")
            return edge_router.handle_http(url, method, headers, body)

        sync_client = CloudSyncClient(
            store=store,
            credential_store=cred_store,
            transport=edge_transport,
        )
        self.addCleanup(sync_client.close)

        telemetry = _sample_high_temp_ram_telemetry()
        device_info = extract_safe_device_info(telemetry)
        paired = sync_client.pair_device(
            pairing_code=pairing_code,
            device_info=device_info,
            cloud_api_url="https://demo-project.supabase.co",
        )
        self.assertTrue(paired["paired"])
        self.assertEqual(paired["cloud_api_url"], "https://demo-project.supabase.co/functions/v1")
        device_id = paired["device_id"]

        # Single-use pairing code cannot be reused
        with self.assertRaises(RuntimeError):
            sync_client.pair_device(
                pairing_code=pairing_code,
                device_info=device_info,
                cloud_api_url="https://demo-project.supabase.co",
            )

        # Heartbeat sets Online
        hb = sync_client.send_heartbeat(device_info)
        self.assertTrue(hb["ok"])
        self.assertTrue(edge_router.devices[device_id]["is_online"])

        # Website user creates a diagnosis job -> Agent polls -> no double-claim
        job_status, created_job = edge_router.create_diagnosis_job(
            "user-a-token",
            device_id=device_id,
            category_id="suhu_daya",
            requested_symptoms=["G08", "G07"],
        )
        self.assertEqual(job_status, 201)
        job_id = str(created_job["id"])

        poll_1 = sync_client.poll_next_job()
        self.assertTrue(poll_1["ok"])
        assert isinstance(poll_1["job"], dict)
        self.assertEqual(poll_1["job"]["id"], job_id)

        poll_2 = sync_client.poll_next_job()
        self.assertTrue(poll_2["ok"])
        self.assertIsNone(poll_2["job"])

        # Transition job to running
        self.assertTrue(sync_client.update_job_status(job_id, "running"))
        self.assertEqual(edge_router.jobs[job_id]["status"], "running")

        # Simulate internet drop right before submitting result -> saved locally & flushed when reconnected
        network_online["value"] = False
        diagnosis = run_local_diagnosis(
            telemetry=telemetry,
            user_symptom_ids=["G08", "G07"],
            category_id="suhu_daya",
            device_id=device_id,
            job_id=job_id,
            consent_granted=True,
        )
        store.save_diagnosis(diagnosis)
        offline_sync = sync_client.flush_pending(limit=10)
        self.assertEqual(offline_sync["synced"], 0)
        self.assertEqual(offline_sync["failed"], 1)

        network_online["value"] = True
        online_sync = sync_client.flush_pending(limit=10, force_retry_failed=True)
        self.assertEqual(online_sync["synced"], 1)
        self.assertEqual(edge_router.jobs[job_id]["status"], "completed")
        self.assertEqual(edge_router.jobs[job_id]["result_id"], diagnosis["diagnosis_id"])

        # Idempotent replay returns duplicate=True
        creds = cred_store.load()
        assert creds is not None
        dup_status, dup_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-submit-result",
            "POST",
            {
                "Authorization": f"Bearer {creds['device_token']}",
                "X-Idempotency-Key": str(diagnosis["idempotency_key"]),
            },
            diagnosis,
        )
        self.assertEqual(dup_status, 200)
        self.assertTrue(dup_body["duplicate"])

        # Owner-only cancellation: User B cannot cancel User A's job, User A can cancel pending job
        _, pending_job = edge_router.create_diagnosis_job("user-a-token", device_id=device_id)
        pending_job_id = str(pending_job["id"])
        deny_cancel, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/cancel-diagnosis-job",
            "POST",
            {"Authorization": "Bearer user-b-token"},
            {"job_id": pending_job_id},
        )
        self.assertEqual(deny_cancel, 404)

        ok_cancel, cancel_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/cancel-diagnosis-job",
            "POST",
            {"Authorization": "Bearer user-a-token"},
            {"job_id": pending_job_id},
        )
        self.assertEqual(ok_cancel, 200)
        self.assertTrue(cancel_body["cancelled"])
        self.assertEqual(edge_router.jobs[pending_job_id]["status"], "cancelled")

        # Graceful Ctrl+C disconnect (revoke=False) marks offline without revoking credentials
        disc_offline = sync_client.disconnect_cloud(revoke=False)
        self.assertTrue(disc_offline["remote_acknowledged"])
        self.assertFalse(disc_offline["revoked"])
        self.assertEqual(edge_router.devices[device_id]["device_status"], "offline")
        self.assertIsNotNone(cred_store.load())

        # User B cannot revoke User A's device
        deny_revoke, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-disconnect",
            "POST",
            {"Authorization": "Bearer user-b-token"},
            {"device_id": device_id, "revoke": True},
        )
        self.assertEqual(deny_revoke, 404)

        # User A revokes device -> subsequent heartbeat/poll/submit rejected with 401
        ok_revoke, revoke_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-disconnect",
            "POST",
            {"Authorization": "Bearer user-a-token"},
            {"device_id": device_id, "revoke": True},
        )
        self.assertEqual(ok_revoke, 200)
        self.assertTrue(revoke_body["revoked"])

        hb_after = sync_client.send_heartbeat(device_info)
        self.assertFalse(hb_after["ok"])
        self.assertTrue(hb_after["revoked"])

    def test_06_zero_config_anonymous_register_claim_guest_hub_rotate_and_account_link(self) -> None:
        edge_router = MockSupabaseEdgeRouter()
        store = LocalDiagnosisStore(self._tmp_path / "zc_e2e.db")
        cred_store = AgentCredentialStore(
            storage_path=self._tmp_path / "creds_zc.json",
            use_windows_keyring=False,
        )

        def edge_transport(
            url: str,
            method: str,
            headers: dict[str, str],
            body: dict[str, object] | None,
            _timeout: float,
        ) -> tuple[int, dict[str, object]]:
            return edge_router.handle_http(url, method, headers, body)

        sync_client = CloudSyncClient(
            store=store,
            credential_store=cred_store,
            transport=edge_transport,
        )
        self.addCleanup(sync_client.close)

        telemetry = _sample_high_temp_ram_telemetry()
        device_info = extract_safe_device_info(telemetry)
        device_uuid = str(uuid.uuid4())

        # 1. Registrasi otomatis tanpa login -> device unclaimed + initial claim token
        reg = sync_client.register_anonymous_device(
            device_uuid=device_uuid,
            device_info=device_info,
            cloud_api_url="https://demo-project.supabase.co",
            telemetry_snapshot=telemetry,
            issue_claim_token=True,
        )
        self.assertTrue(reg["registered"])
        self.assertEqual(reg["claim_status"], "unclaimed")
        device_id = str(reg["device_id"])
        claim_token = str(reg["claim_token"])
        self.assertTrue(claim_token.startswith("fxt_claim_"))
        self.assertIsNotNone(edge_router.devices[device_id]["latest_telemetry"])

        # 2. Replay device_uuid yang sama dari mesin lain ditolak 409 (anti-hijack)
        alt_store = AgentCredentialStore(storage_path=self._tmp_path / "alt.json", use_windows_keyring=False)
        alt_client = CloudSyncClient(store=store, credential_store=alt_store, transport=edge_transport)
        self.addCleanup(alt_client.close)
        with self.assertRaises(DeviceConflictError):
            alt_client.register_anonymous_device(
                device_uuid=device_uuid,
                device_info=device_info,
                cloud_api_url="https://demo-project.supabase.co",
            )

        # 3. Browser anonim menukarkan claim token -> sesi tamu terisolasi; token klaim sekali pakai
        claim_status_code, claim_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/claim-device",
            "POST",
            {},
            {"claim_token": claim_token},
        )
        self.assertEqual(claim_status_code, 200)
        self.assertEqual(claim_body["mode"], "guest_claimed")
        guest_token = str(claim_body["guest_session_token"])
        self.assertTrue(guest_token.startswith("fxt_guest_"))

        reuse_code, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/claim-device",
            "POST",
            {},
            {"claim_token": claim_token},
        )
        self.assertEqual(reuse_code, 401)

        # 4. Guest dapat memicu diagnosis jarak jauh, Agent mengeksekusi, guest membaca detailnya
        start_code, start_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/guest-device-hub",
            "POST",
            {"X-Guest-Session": guest_token},
            {"action": "start_diagnosis", "category_id": "suhu_daya", "symptom_ids": ["G08"]},
        )
        self.assertEqual(start_code, 201)
        job_id = str(start_body["job"]["id"])

        polled = sync_client.poll_next_job()
        self.assertEqual(polled["job"]["id"], job_id)
        diag = run_local_diagnosis(telemetry=telemetry, user_symptom_ids=["G08"], device_id=device_id, job_id=job_id)
        store.save_diagnosis(diag)
        sync_res = sync_client.flush_pending(limit=5)
        self.assertEqual(sync_res["synced"], 1)

        detail_code, detail_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/guest-device-hub",
            "POST",
            {"X-Guest-Session": guest_token},
            {"action": "diagnosis_detail", "diagnosis_id": diag["diagnosis_id"]},
        )
        self.assertEqual(detail_code, 200)
        self.assertEqual(detail_body["diagnosis"]["id"], diag["diagnosis_id"])

        # 5. Rotasi kredensial perangkat: token v1 lama langsung tidak berlaku, token v2 aktif
        old_creds = cred_store.load()
        assert old_creds is not None
        old_token = old_creds["device_token"]
        rotated = sync_client.rotate_credential()
        self.assertTrue(rotated["rotated"])
        self.assertEqual(rotated["credential_version"], 2)

        old_hb_code, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/agent-heartbeat",
            "POST",
            {"Authorization": f"Bearer {old_token}"},
            {},
        )
        self.assertEqual(old_hb_code, 401)
        new_hb = sync_client.send_heartbeat(device_info, telemetry_snapshot=telemetry)
        self.assertTrue(new_hb["ok"])

        # 6. Opsional: Pengguna login ke akun lalu menautkan perangkat tamu + memigrasikan riwayat
        link_code, link_body = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/link-device-to-account",
            "POST",
            {"Authorization": "Bearer user-a-token"},
            {"guest_session_token": guest_token},
        )
        self.assertEqual(link_code, 200)
        self.assertTrue(link_body["linked"])
        self.assertEqual(link_body["migrated_diagnoses_count"], 1)
        self.assertEqual(edge_router.devices[device_id]["user_id"], "user-a")
        self.assertEqual(edge_router.diagnoses[diag["diagnosis_id"]]["user_id"], "user-a")

        # Sesi tamu otomatis dicabut setelah ditautkan ke akun; akun lain tidak bisa mengakses
        guest_after_code, _ = edge_router.handle_http(
            "https://demo-project.supabase.co/functions/v1/guest-device-hub",
            "POST",
            {"X-Guest-Session": guest_token},
            {"action": "status"},
        )
        self.assertEqual(guest_after_code, 401)

        deny_b_code, _ = edge_router.create_diagnosis_job("user-b-token", device_id=device_id)
        self.assertEqual(deny_b_code, 403)
        allow_a_code, _ = edge_router.create_diagnosis_job("user-a-token", device_id=device_id)
        self.assertEqual(allow_a_code, 201)

    def test_07_option_a_website_create_scan_claim_uri_telemetry_and_status_e2e(self) -> None:
        """Alur penuh Option A: create-scan -> claim-device -> submit-telemetry -> get-scan-status + ownership check."""
        edge_router = MockSupabaseEdgeRouter()
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            store = LocalDiagnosisStore(tmp_path / "opt_a_e2e.db")
            cred_store = AgentCredentialStore(storage_path=tmp_path / "opt_a_creds.json", use_windows_keyring=False)
            sync_client = CloudSyncClient(
                store=store,
                credential_store=cred_store,
                transport=edge_router.handle_http,
                supabase_publishable_key="sb_publishable_11q5wpWjQJigjLvxg83dkA_wxr8QvtQ",
            )
            self.addCleanup(sync_client.close)

            # 1. Website tamu membuat scan session waiting_for_agent
            create_code, create_body = edge_router.handle_http(
                "https://demo-project.supabase.co/functions/v1/create-scan",
                "POST",
                {},
                {"prefer_claim": True, "category_id": "suhu_daya", "symptom_ids": ["G08"]},
            )
            self.assertEqual(create_code, 201)
            scan_data = create_body["data"]
            scan_id = str(scan_data["scan_session_id"])
            claim_token = str(scan_data["claim_token"])
            guest_token = str(scan_data["guest_session_token"])
            self.assertEqual(scan_data["status"], "waiting_for_agent")
            self.assertTrue(str(scan_data["claim_uri"]).startswith("fixit://claim?token=fxt_claim_"))

            # 2. Agent menukarkan token dari URI fixit://claim?token=...
            telemetry = _sample_high_temp_ram_telemetry()
            device_info = extract_safe_device_info(telemetry)
            claim_res = sync_client.claim_device_with_token(
                claim_token=claim_token,
                device_uuid="88888888-1111-4222-8333-444444444444",
                device_info=device_info,
                cloud_api_url="https://demo-project.supabase.co",
            )
            self.assertTrue(claim_res["claimed"])
            self.assertEqual(claim_res["scan_session_id"], scan_id)

            # 3. Agent melaporkan transisi collecting -> uploading lalu mengirim telemetry ke Edge Engine
            self.assertTrue(sync_client.update_job_status(scan_id, "collecting"))
            self.assertTrue(sync_client.update_job_status(scan_id, "uploading"))
            idem_key = f"idem-{scan_id}"
            submit_res = sync_client.submit_telemetry(
                telemetry,
                scan_session_id=scan_id,
                user_symptoms=["G08"],
                category_id="suhu_daya",
                idempotency_key=idem_key,
                consent_granted=True,
            )
            self.assertEqual(submit_res["risk_level"], "kritis")
            report_id = str(submit_res["report_id"])

            # Retry dengan idempotency key yang sama mengembalikan report yang sama tanpa duplikasi
            dup_res = sync_client.submit_telemetry(
                telemetry,
                scan_session_id=scan_id,
                user_symptoms=["G08"],
                category_id="suhu_daya",
                idempotency_key=idem_key,
                consent_granted=True,
            )
            self.assertEqual(dup_res["report_id"], report_id)
            self.assertTrue(dup_res["duplicate"])

            # 4. Website membaca status scan (hanya pemilik guest session yang diizinkan)
            status_code, status_body = edge_router.handle_http(
                "https://demo-project.supabase.co/functions/v1/get-scan-status",
                "POST",
                {"X-Guest-Session": guest_token},
                {"scan_session_id": scan_id},
            )
            self.assertEqual(status_code, 200)
            status_data = status_body["data"]
            self.assertEqual(status_data["scan_session"]["status"], "completed")
            self.assertEqual(status_data["report"]["id"], report_id)
            self.assertEqual(status_data["report"]["engine_source"], "edge_function")

            deny_code, _ = edge_router.handle_http(
                "https://demo-project.supabase.co/functions/v1/get-scan-status",
                "POST",
                {"X-Guest-Session": "fxt_guest_unauthorized_other"},
                {"scan_session_id": scan_id},
            )
            self.assertEqual(deny_code, 403)


if __name__ == "__main__":
    unittest.main()
