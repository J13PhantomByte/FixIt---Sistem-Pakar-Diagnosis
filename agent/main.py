"""Entry point utama FixIt Diagnostic Agent (Windows .exe & lintas platform)."""

from __future__ import annotations

import argparse
import json
import os
import signal
import socket
import sys

from agent.collectors.collector import HardwareCollector
from agent.local_server import AgentHttpServer
from agent.security import (
    PairingSessionManager,
    get_allowed_origins,
    set_extra_allowed_origins,
)
from agent.version import AGENT_NAME, AGENT_VERSION, DEFAULT_HOST, DEFAULT_PORT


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
    print(f" Status        : BERJALAN ({engine_label})")
    print(f" Alamat Lokal  : http://{host}:{port} (khusus 127.0.0.1)")
    print(f" Health Check  : http://{host}:{port}/health")
    print(f" Kode Pairing  : {pairing_code}")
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


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.allowed_origin:
        set_extra_allowed_origins(args.allowed_origin)

    collector = HardwareCollector(min_interval_seconds=1.5)

    if args.self_check:
        snapshot = collector.collect(force_refresh=True)
        print(json.dumps(snapshot.to_dict(), indent=2, ensure_ascii=False))
        return 0

    host = DEFAULT_HOST  # Selalu ikat hanya ke 127.0.0.1 (tidak pernah 0.0.0.0)
    port = args.port
    if port < 1024 or port > 65535:
        print(
            f"[FixIt Agent] Port tidak valid: {port}. Gunakan port antara 1024 dan 65535.",
            file=sys.stderr,
        )
        _pause_if_frozen_error(args.no_pause)
        return 1

    port_ok, bind_err = _check_port_available(host, port)
    if not port_ok:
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

    # Gunakan FastAPI + Uvicorn apabila tersedia (seperti pada build Windows .exe),
    # atau fallback otomatis ke server HTTP/SSE stdlib Python tanpa dependensi eksternal.
    use_fastapi = False
    try:
        import fastapi  # type: ignore[import-not-found]
        import uvicorn  # type: ignore[import-not-found]

        use_fastapi = bool(fastapi and uvicorn)
    except ImportError:
        use_fastapi = False

    engine_label = "FastAPI/Uvicorn" if use_fastapi else "Python HTTP/SSE"
    _print_banner(host, port, session_manager.pairing_code, engine_label)

    if use_fastapi:
        import uvicorn  # type: ignore[import-not-found]
        from agent.fastapi_app import create_agent_fastapi_app

        app = create_agent_fastapi_app(collector, session_manager)
        try:
            uvicorn.run(app, host=host, port=port, log_level="warning")
        except (OSError, SystemExit) as exc:
            print(
                f"Gagal memulai layanan di {host}:{port} ({exc}). "
                "Pastikan tidak ada proses FixIt Agent lain yang sudah berjalan.",
                file=sys.stderr,
            )
            _pause_if_frozen_error(args.no_pause)
            return 1
        return 0

    try:
        server = AgentHttpServer((host, port), collector, session_manager)
    except OSError as exc:
        print(
            f"Gagal memulai layanan di {host}:{port} ({exc}). "
            "Pastikan tidak ada proses FixIt Agent lain yang sudah berjalan.",
            file=sys.stderr,
        )
        _pause_if_frozen_error(args.no_pause)
        return 1

    def _shutdown(_signum: int, _frame: object) -> None:
        import threading

        session_manager.disconnect(regenerate_code=False)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        session_manager.disconnect(regenerate_code=False)
        server.server_close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
