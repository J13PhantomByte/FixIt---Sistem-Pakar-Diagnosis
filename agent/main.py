"""Entry point utama FixIt Diagnostic Agent (Aplikasi Terminal Cloud-Connected)."""

from __future__ import annotations

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import platform
import signal
import sys
import threading
import time
from typing import Any

# Pastikan root repositori ada di sys.path saat dijalankan langsung (`python agent/main.py`)
if not getattr(sys, "frozen", False):
    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

from agent.autostart import set_windows_autostart  # noqa: E402
from agent.collectors.collector import HardwareCollector  # noqa: E402
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis  # noqa: E402
from agent.local_store import LocalDiagnosisStore  # noqa: E402
from agent.sync_client import (  # noqa: E402
    DEFAULT_CLOUD_API_URL,
    CloudSyncClient,
    compute_poll_backoff,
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


def _setup_logger() -> logging.Logger:
    """Konfigurasi logger file aman tanpa pernah mencatat kode pairing atau token perangkat."""
    logger = logging.getLogger("fixit.agent")
    _close_logger_handlers(logger)
    logger.setLevel(logging.INFO)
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
    return logger


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="FixIt-Diagnostic-Agent",
        description=f"{AGENT_NAME} v{AGENT_VERSION} - Klien Terminal Diagnosis Lokal & Cloud HTTPS.",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Jalankan satu kali pembacaan hardware read-only dan cetak hasil JSON lalu keluar.",
    )
    parser.add_argument(
        "--pair-cloud",
        type=str,
        default=None,
        help="Pasangkan Agent ini ke akun FixIt menggunakan kode pairing dari website.",
    )
    parser.add_argument(
        "--cloud-url",
        type=str,
        default=DEFAULT_CLOUD_API_URL,
        help="URL project Supabase (https://<PROJECT-REF>.supabase.co).",
    )
    parser.add_argument(
        "--device-name",
        type=str,
        default=None,
        help="Nama perangkat kustom saat melakukan pairing cloud.",
    )
    parser.add_argument(
        "--disconnect-cloud",
        action="store_true",
        help="Cabut kredensial perangkat di cloud secara permanen dan hapus kredensial lokal.",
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
        help="Tampilkan status pairing cloud & antrean diagnosis SQLite lokal sebagai JSON.",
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
        help="Jangan menahan jendela terminal saat terjadi error startup.",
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


def _print_startup_header(device_info: dict[str, Any]) -> None:
    print("=" * 72, flush=True)
    print(f"[INIT] {AGENT_NAME} v{AGENT_VERSION} starting...", flush=True)
    print(
        f"[OK] Loaded Knowledge Base v{KNOWLEDGE_BASE_VERSION} "
        f"({len(RULES)} rules, {len(SYMPTOMS)} symptoms)",
        flush=True,
    )
    print(
        f"[DEVICE] Hostname: {device_info.get('hostname', 'unknown-host')} | "
        f"OS: {device_info.get('os_name', 'Unknown')}",
        flush=True,
    )
    print("=" * 72, flush=True)


def _interactive_terminal_pair(
    sync_client: CloudSyncClient,
    collector: HardwareCollector,
    default_cloud_url: str,
) -> bool:
    """Memandu pairing interaktif di jendela terminal apabila Agent dibuka pertama kali tanpa argumen."""
    print("[CLOUD] Perangkat ini belum dipasangkan ke akun website FixIt.", flush=True)
    print("        1. Masuk ke website FixIt -> tab 'Agent PC' -> klik 'Buat Kode Pairing Cloud'.", flush=True)
    print("        2. Masukkan URL Supabase Cloud dan Kode Pairing di bawah ini.", flush=True)
    print("-" * 72, flush=True)

    try:
        prompt_url = f"URL Supabase Cloud [{default_cloud_url or 'https://<PROJECT-REF>.supabase.co'}]: "
        entered_url = input(prompt_url).strip() or default_cloud_url
        validate_cloud_base_url(entered_url)

        entered_code = input("Kode Pairing (8 karakter): ").strip().upper()
        if not entered_code:
            print("[ERR] Kode pairing tidak boleh kosong.", file=sys.stderr, flush=True)
            return False

        entered_name = input("Nama Perangkat (opsional, Enter untuk default): ").strip() or None
        snapshot = collector.collect(force_refresh=True)
        device_info = extract_safe_device_info(snapshot.to_dict())
        paired = sync_client.pair_device(
            pairing_code=entered_code,
            device_info=device_info,
            cloud_api_url=entered_url,
            device_name=entered_name,
        )
        print(
            f"[OK] Pairing berhasil! Perangkat '{paired['device_name']}' siap menerima job cloud.",
            flush=True,
        )
        return True
    except KeyboardInterrupt:
        print("\n[INFO] Pairing dibatalkan oleh pengguna.", flush=True)
        return False
    except Exception as exc:
        print(f"[ERR] Pairing cloud gagal: {redact_secrets(str(exc))}", file=sys.stderr, flush=True)
        return False


def execute_claimed_job(
    job: dict[str, Any],
    collector: HardwareCollector,
    local_store: LocalDiagnosisStore,
    sync_client: CloudSyncClient,
    device_id: str,
    logger: logging.Logger,
) -> bool:
    """Menjalankan satu job diagnosis yang diklaim dari cloud menggunakan Forward Chaining lokal."""
    job_id = str(job.get("id") or "")
    if not job_id:
        return False

    print(f"[JOB] Received diagnosis job #{job_id}", flush=True)
    logger.info("Menerima diagnosis job %s", job_id)

    try:
        sync_client.update_job_status(job_id, "running")
    except Exception as exc:
        logger.warning("Gagal melaporkan status running untuk job %s: %s", job_id, type(exc).__name__)

    try:
        print("[SCAN] Collecting CPU, RAM, Disk, Battery, Network, Temperature...", flush=True)
        snapshot = collector.collect(force_refresh=True)

        raw_symptoms = job.get("requested_symptoms")
        symptom_ids: list[str] | None = None
        if isinstance(raw_symptoms, list):
            cleaned = [str(item).strip().upper() for item in raw_symptoms if isinstance(item, str) and item.strip()]
            if cleaned:
                symptom_ids = cleaned

        raw_cat = job.get("category_id")
        category_id = str(raw_cat).strip() if isinstance(raw_cat, str) and raw_cat.strip() else None

        print("[ENGINE] Running Forward Chaining...", flush=True)
        diagnosis = run_local_diagnosis(
            telemetry=snapshot.to_dict(),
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
            logger.info("Job %s selesai dan tersinkronisasi.", job_id)
            return True

        print(
            f"[WARN] Gagal mengirim hasil ke cloud ({redact_secrets(err or 'offline')}). "
            "Hasil disimpan aman di SQLite lokal untuk dikirim ulang otomatis.",
            file=sys.stderr,
            flush=True,
        )
        logger.warning("Job %s tersimpan di antrean offline: %s", job_id, redact_secrets(err or "offline"))
        return False
    except Exception as exc:
        err_msg = redact_secrets(str(exc)) or type(exc).__name__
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
) -> int:
    """Loop utama worker terminal: heartbeat berkala, polling job, retry offline, dan graceful shutdown."""
    creds = sync_client.get_paired_credentials()
    if not creds:
        return 1

    poll_interval = max(2.0, min(10.0, float(poll_interval_seconds)))
    heartbeat_interval = max(15.0, min(30.0, float(heartbeat_interval_seconds)))

    print("[CLOUD] Authenticating with Supabase...", flush=True)
    hb = sync_client.send_heartbeat(device_info)
    if hb.get("revoked"):
        print(
            f"[ERR] Kredensial perangkat ditolak atau telah dicabut ({hb.get('detail', 'unauthorized')}).",
            file=sys.stderr,
            flush=True,
        )
        print("      Jalankan ulang dengan --pair-cloud <KODE> untuk pairing ulang.", flush=True)
        return 1

    if hb.get("ok"):
        poll_interval = max(2.0, min(10.0, float(hb.get("poll_interval_seconds") or poll_interval)))
        heartbeat_interval = max(
            15.0, min(30.0, float(hb.get("heartbeat_interval_seconds") or heartbeat_interval))
        )
        print(
            f"[CLOUD] Connected · Online · Polling diagnosis jobs every {poll_interval:.1f}s "
            "(Press Ctrl+C to stop)",
            flush=True,
        )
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

            # 2. Kirim heartbeat berkala
            now_mono = time.monotonic()
            if (now_mono - last_heartbeat_at) >= heartbeat_interval:
                hb_res = sync_client.send_heartbeat(device_info)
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
                        "\n[ERR] Kredensial perangkat dicabut/kedaluwarsa. Lakukan pairing ulang.",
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
                logger.warning("Kesalahan jaringan saat poll job: %s", type(exc).__name__)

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
        logger = _setup_logger()
        args = parse_args(argv)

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

        if args.pair_cloud:
            try:
                snapshot = collector.collect(force_refresh=True)
                device_info = extract_safe_device_info(snapshot.to_dict())
                paired = sync_client.pair_device(
                    pairing_code=args.pair_cloud,
                    device_info=device_info,
                    cloud_api_url=args.cloud_url,
                    device_name=args.device_name,
                )
                print(json.dumps(paired, indent=2, ensure_ascii=False))
                return 0
            except Exception as exc:
                print(f"[ERR] Pairing cloud gagal: {redact_secrets(str(exc))}", file=sys.stderr)
                _pause_if_frozen_error(args.no_pause)
                return 1

        if args.disconnect_cloud:
            res = sync_client.disconnect_cloud(revoke=True)
            print(json.dumps(res, indent=2, ensure_ascii=False))
            return 0

        if args.sync_status:
            creds = sync_client.get_paired_credentials()
            print(
                json.dumps(
                    {
                        "agent_version": AGENT_VERSION,
                        "knowledge_base_version": KNOWLEDGE_BASE_VERSION,
                        "cloud_paired": creds is not None,
                        "device_id": creds.get("device_id") if creds else None,
                        "device_name": creds.get("device_name") if creds else None,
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

        device_info = _collect_lightweight_device_info(collector)
        _print_startup_header(device_info)

        if not sync_client.is_cloud_paired():
            if sys.stdin and sys.stdin.isatty() and not args.no_pause:
                if not _interactive_terminal_pair(sync_client, collector, args.cloud_url):
                    _pause_if_frozen_error(args.no_pause)
                    return 1
            else:
                print(
                    "[ERR] Perangkat belum dipasangkan. Jalankan:\n"
                    "      FixIt-Diagnostic-Agent.exe --pair-cloud <KODE> --cloud-url https://<PROJECT-REF>.supabase.co",
                    file=sys.stderr,
                )
                return 1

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
