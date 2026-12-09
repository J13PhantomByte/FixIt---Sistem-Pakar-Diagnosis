"""Entry point utama FixIt Diagnostic Agent (Windows .exe & lintas platform)."""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys

from agent.collectors.collector import HardwareCollector
from agent.local_server import AgentHttpServer
from agent.security import PairingSessionManager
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
    return parser.parse_args(argv)


def _print_banner(host: str, port: int, pairing_code: str) -> None:
    print("=" * 64)
    print(f" {AGENT_NAME} v{AGENT_VERSION} (Read-Only Hardware Diagnostics)")
    print("=" * 64)
    print(f" Layanan Lokal : http://{host}:{port}")
    print(f" Kode Pairing  : {pairing_code}")
    print("-" * 64)
    print(" Cara Menghubungkan ke Website FixIt:")
    print(" 1. Buka halaman 'Agent PC' di website FixIt.")
    print(" 2. Masukkan Kode Pairing di atas dan centang persetujuan telemetri.")
    print(" 3. Biarkan jendela ini tetap terbuka selama pemantauan berlangsung.")
    print(" Tekan Ctrl+C untuk menghentikan Agent dengan aman.")
    print("=" * 64)
    sys.stdout.flush()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    collector = HardwareCollector(min_interval_seconds=1.5)

    if args.self_check:
        snapshot = collector.collect(force_refresh=True)
        print(json.dumps(snapshot.to_dict(), indent=2, ensure_ascii=False))
        return 0

    host = DEFAULT_HOST  # Selalu ikat hanya ke 127.0.0.1
    port = args.port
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

    _print_banner(host, port, session_manager.pairing_code)

    if use_fastapi:
        import uvicorn  # type: ignore[import-not-found]
        from agent.fastapi_app import create_agent_fastapi_app

        app = create_agent_fastapi_app(collector, session_manager)
        try:
            uvicorn.run(app, host=host, port=port, log_level="warning")
        except OSError as exc:
            print(
                f"Gagal memulai layanan di {host}:{port} ({exc}). "
                "Pastikan tidak ada proses FixIt Agent lain yang sudah berjalan.",
                file=sys.stderr,
            )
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
