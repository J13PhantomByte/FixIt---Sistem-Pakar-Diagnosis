"""Entry point utama FixIt Diagnostic Agent (Windows .exe & lintas platform)."""

from __future__ import annotations

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import signal
import socket
import sys
import threading
import time
import urllib.error
import urllib.request

# Pastikan root repositori ada di sys.path saat dijalankan langsung (`python agent/main.py`)
if not getattr(sys, "frozen", False):
    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

from agent.collectors.collector import HardwareCollector  # noqa: E402
from agent.diagnosis_engine import extract_safe_device_info, run_local_diagnosis  # noqa: E402
from agent.local_server import AgentHttpServer  # noqa: E402
from agent.local_store import LocalDiagnosisStore  # noqa: E402
from agent.security import (  # noqa: E402
    PairingSessionManager,
    get_allowed_origins,
    set_extra_allowed_origins,
)
from agent.sync_client import (  # noqa: E402
    DEFAULT_CLOUD_API_URL,
    DEFAULT_WEB_DASHBOARD_URL,
    BackgroundSyncWorker,
    CloudSyncClient,
)
from agent.version import AGENT_NAME, AGENT_VERSION, DEFAULT_HOST, DEFAULT_PORT  # noqa: E402
from agent.windows_tray import WindowsTrayController, set_windows_autostart  # noqa: E402
from backend.app.knowledge_base.data import KNOWLEDGE_BASE_VERSION  # noqa: E402


def _get_log_file_path() -> Path:
    if os.name == "nt":
        base_dir = Path(os.getenv("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base_dir / "FixItDiagnosticAgent" / "agent.log"
    return Path.home() / ".fixit-agent" / "agent.log"


def _setup_logger() -> logging.Logger:
    """Konfigurasi logger file aman tanpa pernah mencatat kode pairing atau token sesi."""
    logger = logging.getLogger("fixit.agent")
    if logger.handlers:
        return logger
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
        handler.setFormatter(
            logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
        )
        logger.addHandler(handler)
    except OSError:
        logger.addHandler(logging.NullHandler())
    return logger


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="FixIt-Diagnostic-Agent",
        description=f"{AGENT_NAME} v{AGENT_VERSION} - Kolektor telemetri perangkat keras read-only.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.getenv("FIXIT_AGENT_PORT", str(DEFAULT_PORT))),
        help=f"Port lokal pada 127.0.0.1 (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Jalankan satu kali pembacaan hardware dan cetak hasil JSON lalu keluar.",
    )
    parser.add_argument(
        "--pairing-code",
        type=str,
        default=None,
        help="Gunakan kode pairing tertentu (opsional untuk pengujian).",
    )
    parser.add_argument(
        "--allowed-origin",
        action="append",
        default=[],
        help="Tambahkan origin HTTPS website FixIt yang diizinkan (bisa diulang).",
    )
    parser.add_argument(
        "--no-pause",
        action="store_true",
        help="Jangan menahan jendela konsol saat terjadi error startup (untuk skrip/CI).",
    )
    parser.add_argument(
        "--pair-cloud",
        type=str,
        default=None,
        help="Pasangkan Agent ini ke akun website FixIt menggunakan kode pairing cloud.",
    )
    parser.add_argument(
        "--cloud-url",
        type=str,
        default=DEFAULT_CLOUD_API_URL,
        help="URL project Supabase (https://<PROJECT-REF>.supabase.co) untuk sinkronisasi Edge Functions.",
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
        help="Putuskan hubungan perangkat dari cloud dan hapus kredensial tersimpan.",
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
        "--install-autostart",
        action="store_true",
        help="Aktifkan startup otomatis di Windows (HKCU Run).",
    )
    parser.add_argument(
        "--uninstall-autostart",
        action="store_true",
        help="Nonaktifkan startup otomatis di Windows (HKCU Run).",
    )
    parser.add_argument(
        "--tray",
        action="store_true",
        help="Tampilkan ikon System Tray di Windows saat berjalan di latar belakang.",
    )
    return parser.parse_args(argv)


def _check_port_available(host: str, port: int) -> tuple[bool, str | None]:
    """Memastikan port 127.0.0.1:<port> belum dipakai sebelum server dijalankan."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind((host, port))
        return True, None
    except OSError as exc:
        return False, str(exc)
    finally:
        sock.close()


def verify_local_health(host: str, port: int, timeout_seconds: float = 5.0) -> tuple[bool, str | None]:
    """Memverifikasi endpoint GET /api/v1/health benar-benar merespons HTTP 200 pada 127.0.0.1."""
    deadline = time.monotonic() + max(0.5, timeout_seconds)
    last_error: str | None = None
    url = f"http://{host}:{port}/api/v1/health"

    while time.monotonic() < deadline:
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=1.0) as resp:
                if resp.status == 200:
                    payload = json.loads(resp.read().decode("utf-8"))
                    if isinstance(payload, dict) and payload.get("status") in {"ok", "ready"}:
                        return True, None
                    last_error = "Payload /api/v1/health tidak valid."
                else:
                    last_error = f"HTTP status {resp.status}"
        except (urllib.error.URLError, OSError, ValueError) as exc:
            last_error = str(exc)
        time.sleep(0.15)

    return False, last_error or "Timeout menunggu /api/v1/health lokal."


def _pause_if_frozen_error(no_pause: bool) -> None:
    """Jika user membuka .exe langsung di Windows dan gagal, tahan agar pesan error terbaca."""
    if no_pause or not getattr(sys, "frozen", False):
        return
    try:
        if sys.stdin and sys.stdin.isatty():
            input("\nTekan Enter untuk menutup jendela ini...")
    except Exception:
        pass


def _print_banner(host: str, port: int, pairing_code: str, engine_label: str) -> None:
    print("=" * 68)
    print(f" {AGENT_NAME} v{AGENT_VERSION} (Read-Only Hardware Diagnostics)")
    print("=" * 68)
    print(f" Status        : BERJALAN · Terverifikasi Listening ({engine_label})")
    print(f" Alamat Lokal  : http://{host}:{port} (khusus 127.0.0.1)")
    print(f" Health Check  : http://{host}:{port}/api/v1/health")
    print(f" Kode Pairing  : {pairing_code} (berlaku 10 menit)")
    print(f" Origin CORS   : FixIt Vercel HTTPS + {len(get_allowed_origins())} origin terdaftar")
    print("-" * 68)
    print(" Cara Menghubungkan ke Website FixIt:")
    print(" 1. Buka tab 'Agent PC' pada website FixIt (Vercel / localhost).")
    print(" 2. Jika browser meminta izin jaringan lokal (Loopback), klik Izinkan.")
    print(" 3. Masukkan Kode Pairing di atas dan centang persetujuan telemetri.")
    print(" 4. Biarkan jendela ini tetap terbuka selama pemantauan berlangsung.")
    print(" Tekan Ctrl+C untuk menghentikan Agent dengan aman.")
    print("=" * 68)
    sys.stdout.flush()


def _spawn_health_and_rotation_threads(
    host: str,
    port: int,
    session_manager: PairingSessionManager,
    engine_label: str,
    stop_event: threading.Event,
    verified_event: threading.Event,
    logger: logging.Logger,
) -> None:
    def _verify_and_announce() -> None:
        ok, err = verify_local_health(host, port, timeout_seconds=6.0)
        if stop_event.is_set():
            return
        if ok:
            verified_event.set()
            logger.info("Server lokal terverifikasi listening di http://%s:%s/api/v1/health (%s)", host, port, engine_label)
            _print_banner(host, port, session_manager.pairing_code, engine_label)
        else:
            logger.error("Verifikasi /api/v1/health gagal di %s:%s (%s)", host, port, err)
            print(
                f"[FixIt Agent] Peringatan: gagal memverifikasi /api/v1/health lokal ({err}).",
                file=sys.stderr,
            )

    def _watch_pairing_rotation() -> None:
        while not stop_event.wait(15.0):
            new_code = session_manager.refresh_pairing_code_if_expired()
            if new_code:
                logger.info("Kode pairing idle kedaluwarsa dan diperbarui otomatis.")
                print(
                    f"\n[FixIt Agent] Kode pairing sebelumnya kedaluwarsa. Kode baru: {new_code}",
                    flush=True,
                )

    threading.Thread(target=_verify_and_announce, daemon=True).start()
    threading.Thread(target=_watch_pairing_rotation, daemon=True).start()


def _run_stdlib_server(
    host: str,
    port: int,
    collector: HardwareCollector,
    session_manager: PairingSessionManager,
    local_store: LocalDiagnosisStore,
    sync_client: CloudSyncClient,
    no_pause: bool,
    logger: logging.Logger,
) -> int:
    try:
        server = AgentHttpServer(
            (host, port),
            collector,
            session_manager,
            local_store=local_store,
            sync_client=sync_client,
        )
    except OSError as exc:
        logger.exception("Gagal bind AgentHttpServer di %s:%s", host, port)
        print(
            f"Gagal memulai layanan di {host}:{port} ({exc}). "
            "Pastikan tidak ada proses FixIt Agent lain yang sudah berjalan.",
            file=sys.stderr,
        )
        _pause_if_frozen_error(no_pause)
        return 1

    stop_event = threading.Event()
    verified_event = threading.Event()
    _spawn_health_and_rotation_threads(
        host,
        port,
        session_manager,
        "Python HTTP/SSE",
        stop_event,
        verified_event,
        logger,
    )

    def _shutdown(_signum: int, _frame: object) -> None:
        logger.info("Menerima sinyal penghentian; menutup AgentHttpServer dengan aman.")
        stop_event.set()
        session_manager.disconnect(regenerate_code=False)
        threading.Thread(target=server.shutdown, daemon=True).start()

    try:
        signal.signal(signal.SIGINT, _shutdown)
        signal.signal(signal.SIGTERM, _shutdown)
    except ValueError:
        # Tidak berada di main thread (mis. saat dipanggil dari unit test)
        pass

    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        session_manager.disconnect(regenerate_code=False)
        server.server_close()
        logger.info("AgentHttpServer ditutup bersih.")

    return 0


def main(argv: list[str] | None = None) -> int:
    logger = _setup_logger()
    args = parse_args(argv)
    if args.allowed_origin:
        set_extra_allowed_origins(args.allowed_origin)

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
            print(f"[FixIt Agent] Pairing cloud gagal: {exc}", file=sys.stderr)
            _pause_if_frozen_error(args.no_pause)
            return 1

    if args.disconnect_cloud:
        res = sync_client.disconnect_cloud()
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

    host = DEFAULT_HOST  # Selalu ikat hanya ke 127.0.0.1 (tidak pernah 0.0.0.0)
    port = args.port
    if port < 1024 or port > 65535:
        logger.error("Port di luar rentang valid: %s", port)
        print(
            f"[FixIt Agent] Port tidak valid: {port}. Gunakan port antara 1024 dan 65535.",
            file=sys.stderr,
        )
        _pause_if_frozen_error(args.no_pause)
        return 1

    port_ok, bind_err = _check_port_available(host, port)
    if not port_ok:
        logger.warning("Port %s:%s sudah digunakan (%s)", host, port, bind_err)
        print("=" * 68, file=sys.stderr)
        print(f" [GAGAL] Port {host}:{port} sudah digunakan proses lain!", file=sys.stderr)
        print(f" Detail: {bind_err}", file=sys.stderr)
        print("-" * 68, file=sys.stderr)
        print(" Kemungkinan FixIt Diagnostic Agent sudah aktif di jendela lain.", file=sys.stderr)
        print(" Cek di PowerShell Windows:", file=sys.stderr)
        print(f"   Test-NetConnection {host} -Port {port}", file=sys.stderr)
        print(f"   netstat -ano | findstr :{port}", file=sys.stderr)
        print("=" * 68, file=sys.stderr)
        _pause_if_frozen_error(args.no_pause)
        return 1

    session_manager = PairingSessionManager(initial_pairing_code=args.pairing_code)
    sync_worker = BackgroundSyncWorker(sync_client=sync_client, poll_interval_seconds=10.0)
    sync_worker.start()

    if sync_client.is_cloud_paired():
        def _refresh_device_registration() -> None:
            try:
                snap = collector.collect(force_refresh=False).to_dict()
                sync_client.register_device_metadata(extract_safe_device_info(snap))
            except Exception:
                pass

        threading.Thread(target=_refresh_device_registration, daemon=True).start()

    tray_controller: WindowsTrayController | None = None
    if args.tray:
        dashboard_url = (
            os.getenv("FIXIT_DASHBOARD_URL") or DEFAULT_WEB_DASHBOARD_URL
        ).strip() or DEFAULT_WEB_DASHBOARD_URL

        def _tray_diagnose() -> None:
            snap = collector.collect(force_refresh=True)
            c = sync_client.get_paired_credentials()
            diag = run_local_diagnosis(
                telemetry=snap.to_dict(),
                device_id=c.get("device_id") if c else None,
                consent_granted=True,
            )
            local_store.save_diagnosis(diag)
            sync_worker.trigger_now()

        tray_controller = WindowsTrayController(
            tooltip=f"{AGENT_NAME} v{AGENT_VERSION}",
            dashboard_url=f"{dashboard_url.rstrip('/')}/#agent",
            on_diagnose_now=_tray_diagnose,
            on_sync_now=sync_worker.trigger_now,
            on_quit=lambda: os.kill(os.getpid(), signal.SIGTERM),
        )
        tray_controller.start()

    print(f"Memulai {AGENT_NAME} v{AGENT_VERSION} pada http://{host}:{port}...", flush=True)
    logger.info("Memulai %s v%s pada %s:%s", AGENT_NAME, AGENT_VERSION, host, port)

    # Gunakan FastAPI + Uvicorn apabila tersedia (seperti pada build Windows .exe),
    # dan fallback otomatis ke server HTTP/SSE stdlib jika Uvicorn gagal saat startup.
    use_fastapi = False
    try:
        import fastapi  # type: ignore[import-not-found]
        import uvicorn  # type: ignore[import-not-found]

        use_fastapi = bool(fastapi and uvicorn)
    except Exception as exc:
        logger.info("FastAPI/Uvicorn tidak aktif (%s); memakai Python HTTP/SSE.", exc)
        use_fastapi = False

    exit_code = 0
    try:
        if use_fastapi:
            stop_event = threading.Event()
            verified_event = threading.Event()
            try:
                import uvicorn  # type: ignore[import-not-found]
                from agent.fastapi_app import create_agent_fastapi_app

                app = create_agent_fastapi_app(
                    collector,
                    session_manager,
                    local_store=local_store,
                    sync_client=sync_client,
                )
                _spawn_health_and_rotation_threads(
                    host,
                    port,
                    session_manager,
                    "FastAPI/Uvicorn",
                    stop_event,
                    verified_event,
                    logger,
                )
                uvicorn.run(app, host=host, port=port, log_level="warning")
                stop_event.set()
                if verified_event.is_set():
                    logger.info("Server FastAPI/Uvicorn berhenti dengan bersih.")
                    return 0
                logger.warning("Uvicorn keluar sebelum /health terverifikasi; beralih ke fallback stdlib.")
            except (Exception, SystemExit) as exc:
                stop_event.set()
                if verified_event.is_set():
                    logger.info("Server FastAPI/Uvicorn dihentikan: %s", exc)
                    return 0
                logger.exception("FastAPI/Uvicorn gagal saat startup; beralih ke Python HTTP/SSE: %s", exc)
                print(
                    "[FixIt Agent] FastAPI/Uvicorn gagal saat startup; beralih otomatis ke server Python HTTP/SSE...",
                    file=sys.stderr,
                    flush=True,
                )

        exit_code = _run_stdlib_server(
            host,
            port,
            collector,
            session_manager,
            local_store,
            sync_client,
            args.no_pause,
            logger,
        )
    finally:
        sync_worker.stop()
        if tray_controller:
            tray_controller.stop()
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
