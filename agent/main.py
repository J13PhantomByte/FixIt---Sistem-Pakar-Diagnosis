"""Entry point utama FixIt Diagnostic Agent (Zero-Config Terminal Cloud Client)."""

from __future__ import annotations

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import platform
import re
import signal
import sys
import threading
import time
import traceback
from typing import Any
from urllib.parse import parse_qs, urlparse
import uuid
import webbrowser

# Pastikan root repositori ada di sys.path saat dijalankan langsung (`python agent/main.py`)
if not getattr(sys, "frozen", False):
    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

from agent.autostart import set_windows_autostart  # noqa: E402
from agent.collectors.collector import HardwareCollector  # noqa: E402
from agent.config import (  # noqa: E402
    DEFAULT_WEB_DASHBOARD_URL,
    resolve_cloud_config,
    validate_publishable_key,
)
from agent.credentials import load_or_create_device_uuid  # noqa: E402
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis  # noqa: E402
from agent.local_store import LocalDiagnosisStore  # noqa: E402
from agent.sync_client import (  # noqa: E402
    CloudSyncClient,
    DeviceConflictError,
    compute_poll_backoff,
    format_cloud_exception,
    probe_cloud_connectivity,
    redact_secrets,
    validate_cloud_base_url,
)
from agent.version import (  # noqa: E402
    AGENT_NAME,
    AGENT_VERSION,
    DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
    DEFAULT_POLL_INTERVAL_SECONDS,
)
from backend.app.knowledge_base.data import KNOWLEDGE_BASE_VERSION, RULES, SYMPTOMS  # noqa: E402


def _get_log_file_path() -> Path:
    if os.name == "nt":
        base_dir = Path(os.getenv("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base_dir / "FixItDiagnosticAgent" / "agent.log"
    return Path.home() / ".fixit-agent" / "agent.log"


def _close_logger_handlers(logger: logging.Logger) -> None:
    """Mem-flush, menutup, dan melepas seluruh handler logger agar handle file agent.log dilepas di Windows."""
    for handler in list(logger.handlers):
        try:
            handler.flush()
        except Exception:
            pass
        try:
            handler.close()
        except Exception:
            pass
        logger.removeHandler(handler)


class _RedactingStreamHandler(logging.StreamHandler):
    """Stream handler yang menyensor token/kredensial sebelum menulis pesan debug ke stderr."""

    def emit(self, record: logging.LogRecord) -> None:
        try:
            msg = redact_secrets(self.format(record))
            stream = self.stream or sys.stderr
            stream.write(msg + self.terminator)
            self.flush()
        except Exception:
            self.handleError(record)


def _setup_logger(debug: bool = False) -> logging.Logger:
    """Konfigurasi logger file aman tanpa pernah mencatat kode pairing, claim token, atau token perangkat."""
    logger = logging.getLogger("fixit.agent")
    _close_logger_handlers(logger)
    logger.setLevel(logging.DEBUG if debug else logging.INFO)
    logger.propagate = False
    try:
        log_path = _get_log_file_path()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(
            log_path,
            maxBytes=512 * 1024,
            backupCount=3,
            encoding="utf-8",
        )
        handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        logger.addHandler(handler)
    except OSError:
        logger.addHandler(logging.NullHandler())

    if debug:
        stderr_handler = _RedactingStreamHandler(sys.stderr)
        stderr_handler.setLevel(logging.DEBUG)
        stderr_handler.setFormatter(logging.Formatter("[DEBUG] %(name)s: %(message)s"))
        logger.addHandler(stderr_handler)
    return logger


def _log_debug_traceback(logger: logging.Logger, exc: BaseException, debug: bool) -> None:
    """Mencatat stack trace tersensor pada mode --debug tanpa membocorkan kredensial."""
    if not debug:
        return
    raw_tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    safe_tb = redact_secrets(raw_tb).strip()
    if safe_tb:
        logger.debug("Sanitized exception traceback:\n%s", safe_tb)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="FixIt-Diagnostic-Agent",
        description=f"{AGENT_NAME} v{AGENT_VERSION} - Klien Terminal Diagnosis Otomatis & Cloud HTTPS.",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Jalankan satu kali pembacaan hardware read-only dan cetak hasil JSON lalu keluar.",
    )
    parser.add_argument(
        "--check-config",
        action="store_true",
        help="Tampilkan ringkasan konfigurasi publik Supabase tertanam (tanpa kredensial) lalu keluar.",
    )
    parser.add_argument(
        "--probe-cloud",
        action="store_true",
        help="Uji DNS, TLS, dan ketersediaan Edge Functions Supabase secara read-only lalu keluar.",
    )
    parser.add_argument(
        "--debug",
        action="store_true",
        help="Aktifkan log diagnostik HTTP, correlation_id, duration_ms, dan stack trace tersensor.",
    )
    parser.add_argument(
        "--pair-cloud",
        type=str,
        default=None,
        help="(Opsional/Lanjutan) Pasangkan Agent secara manual menggunakan kode pairing akun.",
    )
    parser.add_argument(
        "--cloud-url",
        type=str,
        default=None,
        help="Override URL project Supabase untuk pengujian/pengembangan (https://<PROJECT-REF>.supabase.co).",
    )
    parser.add_argument(
        "--device-name",
        type=str,
        default=None,
        help="Nama perangkat kustom saat registrasi cloud.",
    )
    parser.add_argument(
        "--disconnect-cloud",
        action="store_true",
        help="Cabut kredensial perangkat di cloud secara permanen dan hapus kredensial lokal.",
    )
    parser.add_argument(
        "--rotate-credential",
        action="store_true",
        help="Rotasi kredensial perangkat aktif secara aman tanpa memutus riwayat perangkat.",
    )
    parser.add_argument(
        "--open-dashboard",
        action="store_true",
        help="Buat token klaim sementara (bila belum tertaut) dan buka dashboard FixIt di browser.",
    )
    parser.add_argument(
        "--claim",
        type=str,
        default=None,
        help="Tautkan perangkat dan jalankan scan menggunakan token klaim dari website (fxt_claim_...).",
    )
    parser.add_argument(
        "--claim-uri",
        type=str,
        default=None,
        help="Tangani deep-link URI fixit://claim?token=... dari browser untuk klaim dan scan telemetry.",
    )
    parser.add_argument(
        "--watch",
        action="store_true",
        help="Tetap jalankan worker loop cloud setelah menyelesaikan perintah --claim / --claim-uri.",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Jangan membuka dashboard browser secara otomatis saat startup.",
    )
    parser.add_argument(
        "--skip-initial-scan",
        action="store_true",
        help="Lewati pemindaian hardware & diagnosis otomatis awal saat startup.",
    )
    parser.add_argument(
        "--diagnose-now",
        action="store_true",
        help="Jalankan Forward Chaining lokal 1x, simpan ke SQLite lokal, dan sinkronkan ke cloud.",
    )
    parser.add_argument(
        "--symptoms",
        type=str,
        default="",
        help="Daftar kode gejala tambahan dipisahkan koma (contoh: G01,G08) untuk --diagnose-now.",
    )
    parser.add_argument(
        "--sync-now",
        action="store_true",
        help="Kirim seluruh diagnosis lokal yang tertunda ke backend cloud lalu keluar.",
    )
    parser.add_argument(
        "--sync-status",
        action="store_true",
        help="Tampilkan status registrasi cloud & antrean diagnosis SQLite lokal sebagai JSON.",
    )
    parser.add_argument(
        "--poll-interval",
        type=float,
        default=DEFAULT_POLL_INTERVAL_SECONDS,
        help=f"Interval polling job dalam detik (2.0 - 10.0, default: {DEFAULT_POLL_INTERVAL_SECONDS}).",
    )
    parser.add_argument(
        "--heartbeat-interval",
        type=float,
        default=DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
        help=f"Interval heartbeat status online dalam detik (15.0 - 30.0, default: {DEFAULT_HEARTBEAT_INTERVAL_SECONDS}).",
    )
    parser.add_argument(
        "--install-autostart",
        action="store_true",
        help="Aktifkan startup otomatis Windows (HKCU Run) dengan jendela terminal terlihat.",
    )
    parser.add_argument(
        "--uninstall-autostart",
        action="store_true",
        help="Nonaktifkan startup otomatis Windows (HKCU Run).",
    )
    parser.add_argument(
        "--no-pause",
        action="store_true",
        help="Jangan menahan jendela terminal saat terjadi error startup atau membuka browser otomatis.",
    )
    return parser.parse_args(argv)


def _pause_if_frozen_error(no_pause: bool) -> None:
    """Jika user membuka .exe langsung di Windows dan gagal, tahan agar pesan error terbaca."""
    if no_pause or not getattr(sys, "frozen", False):
        return
    try:
        if sys.stdin and sys.stdin.isatty():
            input("\nTekan Enter untuk menutup jendela ini...")
    except Exception:
        pass


def _collect_lightweight_device_info(collector: HardwareCollector) -> dict[str, Any]:
    """Mengambil metadata OS/hostname ringan tanpa memicu scan sensor berat saat idle."""
    try:
        snapshot = collector.collect(force_refresh=False).to_dict()
        return extract_safe_device_info(snapshot)
    except Exception:
        return {
            "os_family": "windows" if os.name == "nt" else platform.system().lower(),
            "os_name": f"{platform.system()} {platform.release()}".strip(),
            "os_version": platform.version(),
            "hostname": platform.node() or "unknown-host",
            "architecture": platform.machine() or "unknown",
            "processor_name": platform.processor() or None,
        }


def _collect_telemetry_dict(collector: HardwareCollector, force_refresh: bool = False) -> dict[str, Any] | None:
    try:
        return collector.collect(force_refresh=force_refresh).to_dict()
    except Exception:
        return None


def _print_startup_header(device_info: dict[str, Any], device_uuid: str | None = None) -> None:
    os_name = device_info.get("os_name") or "Windows"
    os_family = str(device_info.get("os_family") or "windows").capitalize()
    uuid_suffix = f" | ID: {device_uuid[:8]}..." if device_uuid else ""
    print("=" * 72, flush=True)
    print(f"[INIT] {AGENT_NAME} v{AGENT_VERSION} starting (Zero-Config Mode)...", flush=True)
    print(
        f"[OK] Knowledge Base loaded (v{KNOWLEDGE_BASE_VERSION}, {len(RULES)} rules, {len(SYMPTOMS)} symptoms).",
        flush=True,
    )
    print(
        f"[DEVICE] {os_family} device detected (Hostname: {device_info.get('hostname', 'unknown-host')} | OS: {os_name}{uuid_suffix}).",
        flush=True,
    )
    print("=" * 72, flush=True)


def _open_dashboard_with_claim(
    web_base_url: str,
    claim_token: str | None,
    logger: logging.Logger,
    disabled: bool = False,
) -> bool:
    """Membuka dashboard website FixIt dengan hash claim token sementara tanpa mencatat token ke log."""
    if disabled:
        return False
    base = (web_base_url or DEFAULT_WEB_DASHBOARD_URL).rstrip("/")
    url = f"{base}/#agent?claim={claim_token}" if claim_token else f"{base}/#agent"
    try:
        opened = webbrowser.open(url, new=2)
        if opened:
            print(f"[WEB] Dashboard FixIt dibuka otomatis di browser ({base}/#agent).", flush=True)
            logger.info("Dashboard FixIt dibuka di browser (mode=%s).", "auto_claim" if claim_token else "direct")
        else:
            print(f"[WEB] Buka dashboard FixIt di browser: {base}/#agent", flush=True)
        return bool(opened)
    except Exception as exc:
        logger.warning("Gagal membuka browser otomatis: %s", redact_secrets(type(exc).__name__))
        print(f"[WEB] Buka dashboard FixIt secara manual di: {base}/#agent", flush=True)
        return False


def _run_offline_local_fallback(
    telemetry_dict: dict[str, Any],
    device_id: str | None,
    logger: logging.Logger,
) -> dict[str, Any]:
    """Menjalankan Forward Chaining Python lokal secara eksplisit hanya sebagai fallback saat offline/404."""
    print(
        "[FALLBACK] Edge Engine cloud belum tersedia. Menjalankan Forward Chaining lokal sementara...",
        flush=True,
    )
    diagnosis = run_local_diagnosis(
        telemetry=telemetry_dict,
        device_id=device_id,
        consent_granted=True,
    )
    matched_count = len(diagnosis.get("matched_rules") or [])
    top_title = diagnosis.get("top_conclusion") or "Sistem dalam batas normal / tidak ada aturan cocok"
    print(
        f"[OFFLINE-FALLBACK] Hasil sementara lokal -> {matched_count} aturan cocok ({top_title}).",
        flush=True,
    )
    logger.info("Fallback lokal sementara selesai (%d rules matched).", matched_count)
    return diagnosis


def _run_initial_auto_diagnosis(
    collector: HardwareCollector,
    local_store: LocalDiagnosisStore,
    device_id: str | None,
    logger: logging.Logger,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Menjalankan scan hardware & Forward Chaining lokal eksplisit (helper kompatibilitas offline)."""
    print("[SCAN] Starting automatic hardware diagnosis...", flush=True)
    snapshot_dict = collector.collect(force_refresh=True).to_dict()
    diagnosis = _run_offline_local_fallback(snapshot_dict, device_id, logger)
    local_store.save_diagnosis(diagnosis)
    return snapshot_dict, diagnosis


_CLAIM_TOKEN_RE = re.compile(r"^fxt_claim_[A-Za-z0-9_-]{16,140}$")


def validate_claim_token(raw_token: str) -> str:
    """Memvalidasi format token klaim website/agent tanpa mengeksekusi shell."""
    cleaned = str(raw_token or "").strip()
    if not _CLAIM_TOKEN_RE.fullmatch(cleaned):
        raise ValueError("Format token klaim tidak valid (harus diawali fxt_claim_).")
    return cleaned


def parse_claim_uri(raw_uri: str) -> str:
    """Mem-parsing URI protokol `fixit://claim?token=...` secara ketat dan aman."""
    cleaned = str(raw_uri or "").strip()
    if not cleaned or len(cleaned) > 512:
        raise ValueError("URI klaim kosong atau melebihi batas panjang.")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() != "fixit":
        raise ValueError("Skema URI klaim harus menggunakan fixit://.")
    if (parsed.netloc or "").lower() != "claim":
        raise ValueError("Host URI klaim harus bernilai 'claim' (fixit://claim?token=...).")
    if parsed.path not in {"", "/"}:
        raise ValueError("Path URI klaim tidak diizinkan.")
    query = parse_qs(parsed.query, keep_blank_values=False)
    tokens = query.get("token") or []
    if len(tokens) != 1:
        raise ValueError("URI klaim wajib menyertakan tepat satu parameter query 'token'.")
    return validate_claim_token(tokens[0])


def _extract_job_symptoms_and_category(job: dict[str, Any] | None) -> tuple[list[str] | None, str | None]:
    if not isinstance(job, dict):
        return None, None
    raw_symptoms = job.get("requested_symptoms")
    symptom_ids: list[str] | None = None
    if isinstance(raw_symptoms, list):
        cleaned = [str(item).strip().upper() for item in raw_symptoms if isinstance(item, str) and item.strip()]
        if cleaned:
            symptom_ids = cleaned

    raw_cat = job.get("category_id")
    category_id = str(raw_cat).strip() if isinstance(raw_cat, str) and raw_cat.strip() else None
    return symptom_ids, category_id


def _build_telemetry_queue_record(
    *,
    telemetry: dict[str, Any],
    device_id: str | None,
    scan_session_id: str | None,
    user_symptoms: list[str] | None,
    category_id: str | None,
    diagnosis_id: str | None = None,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    diag_id = diagnosis_id or str(uuid.uuid4())
    idem_key = idempotency_key or str(uuid.uuid4())
    return {
        "record_type": "telemetry_scan",
        "schema_version": "1.0",
        "diagnosis_id": diag_id,
        "idempotency_key": idem_key,
        "device_id": device_id,
        "scan_session_id": scan_session_id,
        "job_id": scan_session_id,
        "category_id": category_id,
        "user_symptoms": list(user_symptoms or []),
        "consent_granted": True,
        "timestamp": str(telemetry.get("collected_at") or ""),
        "telemetry": telemetry,
    }


def execute_claimed_job(
    job: dict[str, Any],
    collector: HardwareCollector,
    local_store: LocalDiagnosisStore,
    sync_client: CloudSyncClient,
    device_id: str,
    logger: logging.Logger,
) -> bool:
    """Menjalankan job scan Option A: kumpulkan telemetry, unggah ke Edge Engine, atau fallback aman offline."""
    job_id = str(job.get("id") or "")
    if not job_id:
        return False

    print(f"[JOB] Received diagnosis job #{job_id}", flush=True)
    logger.info("Menerima diagnosis job %s", job_id)

    try:
        sync_client.update_job_status(job_id, "collecting")
    except Exception as exc:
        logger.warning("Gagal melaporkan status collecting untuk job %s: %s", job_id, format_cloud_exception(exc))

    try:
        print("[SCAN] Collecting CPU, RAM, Disk, Battery, Network, Temperature...", flush=True)
        snapshot = collector.collect(force_refresh=True)
        telemetry_dict = snapshot.to_dict()
        symptom_ids, category_id = _extract_job_symptoms_and_category(job)

        try:
            sync_client.update_job_status(job_id, "uploading")
        except Exception as exc:
            logger.warning("Gagal melaporkan status uploading untuk job %s: %s", job_id, format_cloud_exception(exc))

        telemetry_record = _build_telemetry_queue_record(
            telemetry=telemetry_dict,
            device_id=device_id,
            scan_session_id=job_id,
            user_symptoms=symptom_ids,
            category_id=category_id,
        )
        diag_id = telemetry_record["diagnosis_id"]
        idem_key = telemetry_record["idempotency_key"]

        print("[SYNC] Uploading telemetry to FixIt Cloud Edge Engine...", flush=True)
        try:
            res = sync_client.submit_telemetry(
                telemetry_dict,
                scan_session_id=job_id,
                user_symptoms=symptom_ids,
                category_id=category_id,
                idempotency_key=idem_key,
                diagnosis_id=diag_id,
                consent_granted=True,
            )
            local_store.save_diagnosis(telemetry_record)
            local_store.mark_synced(diag_id, server_synced_at=res.get("synced_at"))
            matched_rules = res.get("matched_rules") if isinstance(res.get("matched_rules"), list) else []
            risk_level = res.get("risk_level") or "unknown"
            print(
                f"[OK] Cloud diagnosis completed -> {len(matched_rules)} rule(s) matched (risk: {risk_level})",
                flush=True,
            )
            logger.info("Job %s selesai diproses Edge Engine (%d rules).", job_id, len(matched_rules))
            return True
        except Exception as submit_exc:
            # Backward compatibility bila backend belum mendeploy submit-telemetry (HTTP 404 NOT_FOUND)
            if getattr(submit_exc, "http_status", None) == 404:
                logger.info("Endpoint submit-telemetry tidak tersedia (404), menjalankan fallback agent-submit-result.")
                try:
                    sync_client.update_job_status(job_id, "running")
                except Exception:
                    pass
                print("[ENGINE] Running Forward Chaining...", flush=True)
                diagnosis = run_local_diagnosis(
                    telemetry=telemetry_dict,
                    user_symptom_ids=symptom_ids,
                    category_id=category_id,
                    device_id=device_id,
                    job_id=job_id,
                    consent_granted=True,
                )
                matched_count = len(diagnosis.get("matched_rules") or [])
                top_title = diagnosis.get("top_conclusion") or "Tidak ada aturan cocok"
                print(f"[OK] Diagnosis completed -> {matched_count} rule(s) matched ({top_title})", flush=True)

                saved = local_store.save_diagnosis(diagnosis)
                print("[SYNC] Uploading result to cloud...", flush=True)
                ok, err = sync_client.sync_record(saved)
                if ok:
                    print("[OK] Synced successfully!", flush=True)
                    logger.info("Job %s selesai dan tersinkronisasi via fallback.", job_id)
                    return True

                err_str = redact_secrets(err or "offline")
                print(
                    f"[WARN] Gagal mengirim hasil ke cloud ({err_str}). "
                    "Hasil disimpan aman di SQLite lokal untuk dikirim ulang otomatis.",
                    file=sys.stderr,
                    flush=True,
                )
                logger.warning("Job %s tersimpan di antrean offline: %s", job_id, err_str)
                return False

            safe_err = format_cloud_exception(submit_exc)
            local_store.save_diagnosis(telemetry_record)
            local_store.mark_failed(diag_id, safe_err)
            print(
                f"[WARN] Gagal mengirim telemetry ke cloud ({safe_err}). "
                "Telemetry disimpan aman di SQLite lokal untuk dikirim ulang otomatis.",
                file=sys.stderr,
                flush=True,
            )
            logger.warning("Job %s telemetry tersimpan di antrean offline: %s", job_id, safe_err)
            return False
    except Exception as exc:
        err_msg = format_cloud_exception(exc)
        print(f"[ERR] Eksekusi job #{job_id} gagal: {err_msg}", file=sys.stderr, flush=True)
        logger.error("Eksekusi job %s gagal: %s", job_id, err_msg)
        try:
            sync_client.update_job_status(
                job_id,
                "failed",
                error_code="AGENT_EXECUTION_ERROR",
                error_message=err_msg,
            )
        except Exception:
            pass
        return False


def run_worker_loop(
    collector: HardwareCollector,
    local_store: LocalDiagnosisStore,
    sync_client: CloudSyncClient,
    device_info: dict[str, Any],
    poll_interval_seconds: float,
    heartbeat_interval_seconds: float,
    stop_event: threading.Event,
    logger: logging.Logger,
    max_iterations: int | None = None,
    *,
    initial_telemetry: dict[str, Any] | None = None,
    web_url: str = DEFAULT_WEB_DASHBOARD_URL,
    no_browser: bool = True,
    pending_device_uuid: str | None = None,
    pending_cloud_url: str | None = None,
    device_name: str | None = None,
) -> int:
    """Loop utama worker terminal: registrasi otomatis tertunda, heartbeat berkala, polling job, retry offline."""
    creds = sync_client.get_paired_credentials()
    poll_interval = max(2.0, min(10.0, float(poll_interval_seconds)))
    heartbeat_interval = max(15.0, min(30.0, float(heartbeat_interval_seconds)))
    browser_opened = False

    if not creds:
        if not pending_cloud_url or not pending_device_uuid:
            return 1
        retry_errors = 0
        while not stop_event.is_set():
            try:
                reg = sync_client.register_anonymous_device(
                    device_uuid=pending_device_uuid,
                    device_info=device_info,
                    cloud_api_url=pending_cloud_url,
                    device_name=device_name,
                    telemetry_snapshot=initial_telemetry,
                    issue_claim_token=not no_browser,
                )
                creds = sync_client.get_paired_credentials()
                print(
                    f"[CLOUD] Perangkat '{reg['device_name']}' berhasil terdaftar otomatis ke cloud FixIt.",
                    flush=True,
                )
                if reg.get("claim_token") and not no_browser:
                    browser_opened = _open_dashboard_with_claim(
                        web_url,
                        str(reg["claim_token"]),
                        logger,
                        disabled=no_browser,
                    )
                break
            except DeviceConflictError as exc:
                print(f"[ERR] {exc}", file=sys.stderr, flush=True)
                return 1
            except Exception as exc:
                retry_errors += 1
                safe_diag = format_cloud_exception(exc)
                logger.warning("Registrasi otomatis tertunda (%s): retrying.", safe_diag)
                if retry_errors == 1:
                    print(
                        f"[WARN] Percobaan ulang registrasi perangkat gagal ({safe_diag}).",
                        file=sys.stderr,
                        flush=True,
                    )
                if max_iterations is not None and retry_errors >= max_iterations:
                    return 0
                stop_event.wait(timeout=compute_poll_backoff(retry_errors, poll_interval))
        if not creds:
            return 0 if stop_event.is_set() else 1

    print("[DEVICE] Registering or authenticating device...", flush=True)
    hb = sync_client.send_heartbeat(device_info, telemetry_snapshot=initial_telemetry)
    if hb.get("revoked"):
        print(
            f"[ERR] Kredensial perangkat ditolak atau telah dicabut ({hb.get('detail', 'unauthorized')}).",
            file=sys.stderr,
            flush=True,
        )
        print("      Jalankan ulang Agent untuk mendaftarkan perangkat sebagai sesi baru.", flush=True)
        return 1

    if hb.get("ok"):
        print("[OK] Device authenticated.", flush=True)
        poll_interval = max(2.0, min(10.0, float(hb.get("poll_interval_seconds") or poll_interval)))
        heartbeat_interval = max(
            15.0, min(30.0, float(hb.get("heartbeat_interval_seconds") or heartbeat_interval))
        )
        print(
            f"[CLOUD] Connected · Online · Polling diagnosis jobs every {poll_interval:.1f}s "
            "(Press Ctrl+C to stop)",
            flush=True,
        )
        if not browser_opened and not no_browser and hb.get("claim_status") == "unclaimed":
            try:
                claim_info = sync_client.create_claim_token()
                browser_opened = _open_dashboard_with_claim(
                    web_url,
                    claim_info["claim_token"],
                    logger,
                    disabled=no_browser,
                )
            except Exception as exc:
                logger.warning("Gagal meminta token klaim awal: %s", format_cloud_exception(exc))
    else:
        print(
            f"[WARN] Belum dapat terhubung ke cloud ({hb.get('detail', 'offline')}). "
            "Akan mencoba ulang otomatis dengan backoff...",
            file=sys.stderr,
            flush=True,
        )

    last_heartbeat_at = time.monotonic()
    consecutive_errors = 0
    iterations = 0

    try:
        while not stop_event.is_set():
            if max_iterations is not None and iterations >= max_iterations:
                break
            iterations += 1

            # 1. Kirim hasil offline tertunda lebih dulu apabila ada
            if local_store.get_sync_summary().get("unsynced_total", 0) > 0:
                flush_res = sync_client.flush_pending(limit=5, force_retry_failed=False)
                if flush_res.get("synced", 0) > 0:
                    print(
                        f"[SYNC] Mengirim ulang {flush_res['synced']} hasil diagnosis tertunda ke cloud.",
                        flush=True,
                    )

            # 2. Kirim heartbeat & snapshot telemetri berkala
            now_mono = time.monotonic()
            if (now_mono - last_heartbeat_at) >= heartbeat_interval:
                live_snapshot = _collect_telemetry_dict(collector, force_refresh=False)
                hb_res = sync_client.send_heartbeat(device_info, telemetry_snapshot=live_snapshot)
                last_heartbeat_at = now_mono
                if hb_res.get("revoked"):
                    print(
                        "\n[ERR] Perangkat ini telah dicabut dari website FixIt. Menghentikan worker...",
                        file=sys.stderr,
                        flush=True,
                    )
                    sync_client.credential_store.clear()
                    return 1

            # 3. Poll & klaim job diagnosis dari Supabase
            try:
                poll_res = sync_client.poll_next_job()
                if poll_res.get("revoked"):
                    print(
                        "\n[ERR] Kredensial perangkat dicabut/kedaluwarsa. Jalankan ulang Agent untuk registrasi baru.",
                        file=sys.stderr,
                        flush=True,
                    )
                    sync_client.credential_store.clear()
                    return 1

                if poll_res.get("ok"):
                    if consecutive_errors > 0:
                        print("[CLOUD] Koneksi ke Supabase pulih kembali.", flush=True)
                    consecutive_errors = 0
                    job = poll_res.get("job")
                    if isinstance(job, dict) and job.get("id"):
                        execute_claimed_job(
                            job=job,
                            collector=collector,
                            local_store=local_store,
                            sync_client=sync_client,
                            device_id=str(creds["device_id"]),
                            logger=logger,
                        )
                        continue
                else:
                    consecutive_errors += 1
                    logger.warning("Poll job gagal: %s", poll_res.get("detail"))
            except Exception as exc:
                consecutive_errors += 1
                logger.warning("Kesalahan jaringan saat poll job: %s", format_cloud_exception(exc))

            wait_sec = compute_poll_backoff(consecutive_errors, poll_interval)
            if max_iterations is not None and iterations >= max_iterations:
                break
            stop_event.wait(timeout=wait_sec)
    finally:
        print("\n[SHUTDOWN] Mengirim status Offline ke cloud...", flush=True)
        sync_client.disconnect_cloud(revoke=False)
        logger.info("Worker terminal berhenti bersih.")

    return 0


def main(argv: list[str] | None = None) -> int:
    logger = logging.getLogger("fixit.agent")
    sync_client: CloudSyncClient | None = None

    try:
        args = parse_args(argv)
        logger = _setup_logger(debug=bool(args.debug))

        collector = HardwareCollector(min_interval_seconds=1.5)
        local_store = LocalDiagnosisStore()
        sync_client = CloudSyncClient(store=local_store)

        if args.install_autostart:
            ok, msg = set_windows_autostart(True)
            print(msg, file=sys.stdout if ok else sys.stderr)
            return 0 if ok else 1

        if args.uninstall_autostart:
            ok, msg = set_windows_autostart(False)
            print(msg, file=sys.stdout if ok else sys.stderr)
            return 0 if ok else 1

        if args.self_check:
            snapshot = collector.collect(force_refresh=True)
            print(json.dumps(snapshot.to_dict(), indent=2, ensure_ascii=False))
            return 0

        if args.check_config:
            cfg = resolve_cloud_config(args.cloud_url)
            url_ok = False
            try:
                validate_cloud_base_url(cfg["supabase_url"])
                url_ok = True
            except ValueError:
                url_ok = False
            key_ok = False
            try:
                validate_publishable_key(cfg["supabase_publishable_key"])
                key_ok = True
            except ValueError:
                key_ok = False
            print(
                json.dumps(
                    {
                        "agent_version": AGENT_VERSION,
                        "frozen": bool(getattr(sys, "frozen", False)),
                        "supabase_url": cfg["supabase_url"],
                        "web_dashboard_url": cfg["web_dashboard_url"],
                        "has_publishable_key": bool(cfg["supabase_publishable_key"]),
                        "publishable_key_valid": key_ok,
                        "config_source": cfg.get("config_source", "unknown"),
                        "cloud_url_valid": url_ok,
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
            return 0 if (url_ok and key_ok) else 1

        if args.probe_cloud:
            probe = probe_cloud_connectivity(args.cloud_url)
            print(json.dumps(probe, indent=2, ensure_ascii=False))
            return 0 if probe.get("overall_ready") else 1

        if args.pair_cloud:
            try:
                cfg = resolve_cloud_config(args.cloud_url)
                snapshot = collector.collect(force_refresh=True)
                device_info = extract_safe_device_info(snapshot.to_dict())
                paired = sync_client.pair_device(
                    pairing_code=args.pair_cloud,
                    device_info=device_info,
                    cloud_api_url=cfg["supabase_url"],
                    device_name=args.device_name,
                )
                print(json.dumps(paired, indent=2, ensure_ascii=False))
                return 0
            except Exception as exc:
                safe_diag = format_cloud_exception(exc)
                _log_debug_traceback(logger, exc, bool(args.debug))
                print(f"[ERR] Pairing cloud gagal: {safe_diag}", file=sys.stderr)
                logger.error("Pairing cloud gagal: %s", safe_diag)
                _pause_if_frozen_error(args.no_pause)
                return 1

        if args.rotate_credential:
            try:
                rotated = sync_client.rotate_credential()
                print(json.dumps(rotated, indent=2, ensure_ascii=False))
                return 0
            except Exception as exc:
                safe_diag = format_cloud_exception(exc)
                print(f"[ERR] Rotasi kredensial gagal: {safe_diag}", file=sys.stderr)
                logger.error("Rotasi kredensial gagal: %s", safe_diag)
                return 1

        if args.disconnect_cloud:
            res = sync_client.disconnect_cloud(revoke=True)
            print(json.dumps(res, indent=2, ensure_ascii=False))
            return 0

        if args.open_dashboard:
            cfg = resolve_cloud_config(args.cloud_url)
            creds = sync_client.get_paired_credentials()
            if not creds:
                print("[ERR] Perangkat belum terdaftar. Jalankan Agent terlebih dahulu.", file=sys.stderr)
                return 1
            try:
                claim_info = sync_client.create_claim_token()
                _open_dashboard_with_claim(cfg["web_dashboard_url"], claim_info["claim_token"], logger, disabled=False)
                return 0
            except Exception as exc:
                safe_diag = format_cloud_exception(exc)
                print(f"[ERR] Gagal membuka dashboard dengan token klaim: {safe_diag}", file=sys.stderr)
                logger.error("Pembuatan claim token gagal: %s", safe_diag)
                return 1

        if args.claim_uri or args.claim:
            try:
                claim_token = parse_claim_uri(args.claim_uri) if args.claim_uri else validate_claim_token(args.claim)
                cfg = resolve_cloud_config(args.cloud_url)
                validate_cloud_base_url(cfg["supabase_url"])
                validate_publishable_key(cfg.get("supabase_publishable_key"))
            except ValueError as exc:
                safe_err = redact_secrets(str(exc))
                print(f"[ERR] Konfigurasi atau token klaim tidak valid: {safe_err}", file=sys.stderr)
                logger.error("Validasi --claim/--claim-uri gagal: %s", safe_err)
                _pause_if_frozen_error(args.no_pause)
                return 1

            device_uuid = load_or_create_device_uuid()
            device_info = _collect_lightweight_device_info(collector)
            _print_startup_header(device_info, device_uuid=device_uuid)
            print("[CLAIM] Menautkan perangkat dengan sesi scan website FixIt...", flush=True)
            try:
                claim_res = sync_client.claim_device_with_token(
                    claim_token=claim_token,
                    device_uuid=device_uuid,
                    device_info=device_info,
                    cloud_api_url=cfg["supabase_url"],
                    device_name=args.device_name,
                )
            except Exception as exc:
                safe_diag = format_cloud_exception(exc)
                _log_debug_traceback(logger, exc, bool(args.debug))
                print(f"[ERR] Klaim perangkat via token website gagal: {safe_diag}", file=sys.stderr)
                logger.error("Klaim token website gagal: %s", safe_diag)
                _pause_if_frozen_error(args.no_pause)
                return 1

            print(
                f"[OK] Perangkat '{claim_res['device_name']}' berhasil ditautkan ({claim_res['claim_status']}).",
                flush=True,
            )

            scan_job = claim_res.get("scan_job") if isinstance(claim_res.get("scan_job"), dict) else None
            scan_session_id = (
                str(claim_res.get("scan_session_id") or (scan_job.get("id") if scan_job else "") or "").strip()
                or None
            )
            telemetry_result: dict[str, Any] | None = None
            queued_offline = False

            if scan_session_id or args.diagnose_now:
                if scan_session_id:
                    sync_client.update_job_status(scan_session_id, "collecting")
                print("[SCAN] Mengumpulkan telemetri hardware read-only...", flush=True)
                snapshot = collector.collect(force_refresh=True)
                telemetry_dict = snapshot.to_dict()
                symptom_ids, category_id = _extract_job_symptoms_and_category(scan_job)

                if scan_session_id:
                    sync_client.update_job_status(scan_session_id, "uploading")

                telemetry_record = _build_telemetry_queue_record(
                    telemetry=telemetry_dict,
                    device_id=claim_res["device_id"],
                    scan_session_id=scan_session_id,
                    user_symptoms=symptom_ids,
                    category_id=category_id,
                )
                diag_id = telemetry_record["diagnosis_id"]
                idem_key = telemetry_record["idempotency_key"]

                try:
                    print("[SYNC] Mengirim telemetri ke FixIt Cloud Edge Engine...", flush=True)
                    telemetry_result = sync_client.submit_telemetry(
                        telemetry_dict,
                        scan_session_id=scan_session_id,
                        user_symptoms=symptom_ids,
                        category_id=category_id,
                        idempotency_key=idem_key,
                        diagnosis_id=diag_id,
                        consent_granted=True,
                    )
                    local_store.save_diagnosis(telemetry_record)
                    local_store.mark_synced(diag_id, server_synced_at=telemetry_result.get("synced_at"))
                    print(
                        f"[OK] Diagnosis cloud selesai (risk: {telemetry_result.get('risk_level', 'unknown')}).",
                        flush=True,
                    )
                except Exception as exc:
                    safe_diag = format_cloud_exception(exc)
                    _log_debug_traceback(logger, exc, bool(args.debug))
                    local_store.save_diagnosis(telemetry_record)
                    local_store.mark_failed(diag_id, safe_diag)
                    queued_offline = True
                    print(
                        f"[WARN] Pengiriman telemetry tertunda ({safe_diag}); tersimpan aman di antrean SQLite.",
                        file=sys.stderr,
                        flush=True,
                    )
                    logger.warning("Upload telemetry pasca-klaim tertunda: %s", safe_diag)

            print(
                json.dumps(
                    {
                        "claimed": True,
                        "mode": claim_res.get("mode"),
                        "device_id": claim_res.get("device_id"),
                        "device_name": claim_res.get("device_name"),
                        "claim_status": claim_res.get("claim_status"),
                        "scan_session_id": scan_session_id,
                        "queued_offline": queued_offline,
                        "report_id": telemetry_result.get("report_id") if telemetry_result else None,
                        "risk_level": telemetry_result.get("risk_level") if telemetry_result else None,
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
            if not args.watch:
                return 0

            stop_event = threading.Event()
            return run_worker_loop(
                collector=collector,
                local_store=local_store,
                sync_client=sync_client,
                device_info=device_info,
                poll_interval_seconds=args.poll_interval,
                heartbeat_interval_seconds=args.heartbeat_interval,
                stop_event=stop_event,
                logger=logger,
                web_url=cfg["web_dashboard_url"],
                no_browser=True,
            )

        if args.sync_status:
            creds = sync_client.get_paired_credentials()
            device_uuid = load_or_create_device_uuid()
            print(
                json.dumps(
                    {
                        "agent_version": AGENT_VERSION,
                        "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
                        "device_uuid": device_uuid,
                        "cloud_paired": creds is not None,
                        "device_id": creds.get("device_id") if creds else None,
                        "device_name": creds.get("device_name") if creds else None,
                        "claim_status": creds.get("claim_status") if creds else "unclaimed",
                        "cloud_api_url": creds.get("cloud_api_url") if creds else None,
                        "summary": local_store.get_sync_summary(),
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
            return 0

        if args.diagnose_now:
            snapshot = collector.collect(force_refresh=True)
            creds = sync_client.get_paired_credentials()
            symptom_list = [s.strip() for s in args.symptoms.split(",") if s.strip()] if args.symptoms else None
            diagnosis = run_local_diagnosis(
                telemetry=snapshot.to_dict(),
                user_symptom_ids=symptom_list,
                device_id=creds.get("device_id") if creds else None,
                consent_granted=True,
            )
            local_store.save_diagnosis(diagnosis)
            sync_report = sync_client.flush_pending(limit=10, force_retry_failed=True)
            stored = local_store.get_diagnosis(diagnosis["diagnosis_id"])
            print(
                json.dumps(
                    {
                        "diagnosis": diagnosis,
                        "local_sync_status": stored["sync_status"] if stored else "pending",
                        "sync_report": sync_report,
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
            return 0

        if args.sync_now:
            report = sync_client.flush_pending(limit=25, force_retry_failed=True)
            print(json.dumps(report, indent=2, ensure_ascii=False))
            return 0

        # Zero-Config Startup Flow
        cfg = resolve_cloud_config(args.cloud_url)
        cloud_url = cfg["supabase_url"]
        web_url = cfg["web_dashboard_url"]
        creds = sync_client.get_paired_credentials()
        device_uuid = load_or_create_device_uuid()

        device_info = _collect_lightweight_device_info(collector)
        _print_startup_header(device_info, device_uuid=device_uuid)

        if not creds and not cloud_url:
            print(
                "[ERR] Konfigurasi cloud Supabase tidak ditemukan pada build ini.\n"
                "      Atur variabel lingkungan FIXIT_SUPABASE_URL atau jalankan dengan --cloud-url https://<PROJECT-REF>.supabase.co",
                file=sys.stderr,
            )
            _pause_if_frozen_error(args.no_pause)
            return 1

        print("[CONFIG] Supabase configuration loaded.", flush=True)
        print("[CLOUD] Connecting to FixIt Cloud...", flush=True)
        effective_cloud_url = cloud_url or (creds.get("cloud_api_url", "") if creds else "")
        try:
            validate_cloud_base_url(effective_cloud_url)
            validate_publishable_key(cfg.get("supabase_publishable_key"))
        except ValueError as exc:
            safe_msg = redact_secrets(str(exc))
            print(f"[ERR] Konfigurasi cloud tidak valid: {safe_msg}", file=sys.stderr, flush=True)
            logger.error("Validasi konfigurasi cloud gagal: %s", safe_msg)
            _pause_if_frozen_error(args.no_pause)
            return 1
        print("[OK] Cloud configuration validated.", flush=True)

        initial_telemetry: dict[str, Any] | None = None
        if not args.skip_initial_scan:
            print(
                "[SCAN] Collecting hardware telemetry (CPU, RAM, Disk, Battery, Network, Thermal)...",
                flush=True,
            )
            initial_telemetry = collector.collect(force_refresh=True).to_dict()

        browser_disabled = bool(args.no_browser or args.no_pause)
        pending_cloud_url: str | None = None

        if not creds:
            print("[DEVICE] Registering or authenticating device...", flush=True)
            try:
                reg = sync_client.register_anonymous_device(
                    device_uuid=device_uuid,
                    device_info=device_info,
                    cloud_api_url=cloud_url,
                    device_name=args.device_name,
                    telemetry_snapshot=initial_telemetry,
                    issue_claim_token=not browser_disabled,
                )
                creds = sync_client.get_paired_credentials()
                print("[OK] Device authenticated.", flush=True)
                print(
                    f"[OK] Perangkat '{reg['device_name']}' terdaftar otomatis (backend: {reg['credential_backend']}).",
                    flush=True,
                )
                if local_store.get_sync_summary().get("unsynced_total", 0) > 0:
                    sync_report = sync_client.flush_pending(limit=10, force_retry_failed=False)
                    if sync_report.get("synced", 0) > 0:
                        print(f"[SYNC] {sync_report['synced']} riwayat antrean SQLite tersinkronisasi.", flush=True)

                if reg.get("claim_token") and not browser_disabled:
                    _open_dashboard_with_claim(web_url, str(reg["claim_token"]), logger, disabled=False)
            except DeviceConflictError as exc:
                _log_debug_traceback(logger, exc, bool(args.debug))
                print(f"[ERR] {exc}", file=sys.stderr, flush=True)
                _pause_if_frozen_error(args.no_pause)
                return 1
            except Exception as exc:
                pending_cloud_url = cloud_url
                safe_diag = format_cloud_exception(exc)
                _log_debug_traceback(logger, exc, bool(args.debug))
                print(
                    f"[WARN] Belum dapat terhubung ke cloud ({safe_diag}). "
                    "Telemetry tersimpan aman di SQLite dan registrasi akan dicoba ulang otomatis.",
                    file=sys.stderr,
                    flush=True,
                )
                logger.warning("Registrasi cloud awal ditunda: %s", safe_diag)
                if initial_telemetry is not None:
                    telemetry_record = _build_telemetry_queue_record(
                        telemetry=initial_telemetry,
                        device_id=None,
                        scan_session_id=None,
                        user_symptoms=None,
                        category_id=None,
                    )
                    local_store.save_diagnosis(telemetry_record)
                    _run_offline_local_fallback(initial_telemetry, None, logger)
        else:
            if local_store.get_sync_summary().get("unsynced_total", 0) > 0:
                sync_report = sync_client.flush_pending(limit=10, force_retry_failed=False)
                if sync_report.get("synced", 0) > 0:
                    print(f"[SYNC] {sync_report['synced']} riwayat antrean SQLite tersinkronisasi.", flush=True)

        if creds and initial_telemetry is not None:
            telemetry_record = _build_telemetry_queue_record(
                telemetry=initial_telemetry,
                device_id=creds.get("device_id"),
                scan_session_id=None,
                user_symptoms=None,
                category_id=None,
            )
            diag_id = telemetry_record["diagnosis_id"]
            idem_key = telemetry_record["idempotency_key"]
            print(
                "[SYNC] Uploading telemetry to FixIt Cloud Edge Engine (TypeScript Forward Chaining)...",
                flush=True,
            )
            try:
                telemetry_res = sync_client.submit_telemetry(
                    initial_telemetry,
                    idempotency_key=idem_key,
                    diagnosis_id=diag_id,
                    consent_granted=True,
                )
                local_store.save_diagnosis(telemetry_record)
                local_store.mark_synced(diag_id, server_synced_at=telemetry_res.get("synced_at"))
                matched_rules = (
                    telemetry_res.get("matched_rules")
                    if isinstance(telemetry_res.get("matched_rules"), list)
                    else []
                )
                risk_level = telemetry_res.get("risk_level") or "unknown"
                print(
                    f"[OK] Cloud diagnosis completed (Edge TypeScript) -> {len(matched_rules)} rule(s) matched (risk: {risk_level}).",
                    flush=True,
                )
                logger.info(
                    "Diagnosis cloud awal selesai via Edge Engine (%d rules, risk=%s).",
                    len(matched_rules),
                    risk_level,
                )
            except Exception as exc:
                safe_diag = format_cloud_exception(exc)
                _log_debug_traceback(logger, exc, bool(args.debug))
                local_store.save_diagnosis(telemetry_record)
                local_store.mark_failed(diag_id, safe_diag)
                print(
                    f"[WARN] Gagal mengirim telemetry ke Edge Engine ({safe_diag}). "
                    "Telemetry disimpan aman di antrean SQLite.",
                    file=sys.stderr,
                    flush=True,
                )
                logger.warning("Upload telemetry awal ditunda: %s", safe_diag)
                _run_offline_local_fallback(initial_telemetry, creds.get("device_id"), logger)

        stop_event = threading.Event()

        def _handle_signal(_signum: int, _frame: object) -> None:
            stop_event.set()

        try:
            signal.signal(signal.SIGINT, _handle_signal)
            signal.signal(signal.SIGTERM, _handle_signal)
        except ValueError:
            pass

        exit_code = run_worker_loop(
            collector=collector,
            local_store=local_store,
            sync_client=sync_client,
            device_info=device_info,
            poll_interval_seconds=args.poll_interval,
            heartbeat_interval_seconds=args.heartbeat_interval,
            stop_event=stop_event,
            logger=logger,
            initial_telemetry=initial_telemetry,
            web_url=web_url,
            no_browser=browser_disabled,
            pending_device_uuid=device_uuid if pending_cloud_url else None,
            pending_cloud_url=pending_cloud_url,
            device_name=args.device_name,
        )
        if exit_code != 0:
            _pause_if_frozen_error(args.no_pause)
        return exit_code
    finally:
        if sync_client is not None:
            sync_client.close()
        _close_logger_handlers(logger)


if __name__ == "__main__":
    raise SystemExit(main())
