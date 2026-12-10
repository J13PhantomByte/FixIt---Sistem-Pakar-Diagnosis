"""Aplikasi utama FastAPI untuk FixIt dengan proteksi keamanan dasar."""

from __future__ import annotations

import logging
import time
from collections import defaultdict, deque
from collections.abc import Awaitable, Callable
from threading import Lock

from dotenv import load_dotenv
from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from backend.app.api.cloud_routes import cloud_router
from backend.app.api.routes import router as api_router
from backend.app.config import get_settings

load_dotenv()
if not logging.getLogger().handlers:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("fixit.api")


class InMemoryRateLimiter:
    """Rate limiter sliding-window per IP yang ringan untuk penggunaan lokal."""

    def __init__(self, max_requests: int, window_seconds: int) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._buckets: dict[str, deque[float]] = defaultdict(deque)
        self._lock = Lock()

    def allow(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            if len(self._buckets) > 2048:
                stale_keys = [
                    k for k, q in self._buckets.items() if not q or q[-1] < cutoff
                ]
                for stale_key in stale_keys:
                    del self._buckets[stale_key]

            bucket = self._buckets[key]
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now - bucket[0])))
                return False, retry_after
            bucket.append(now)
            return True, 0


def create_app() -> FastAPI:
    settings = get_settings()
    rate_limiter = InMemoryRateLimiter(
        max_requests=settings.rate_limit_requests,
        window_seconds=settings.rate_limit_window_seconds,
    )

    app = FastAPI(
        title="FixIt Expert System API",
        version="1.1.0",
        description="API sistem pakar berbasis aturan Forward Chaining untuk diagnosis masalah komputer.",
        docs_url="/docs" if settings.env == "development" else None,
        redoc_url=None,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.allowed_origins),
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization", "X-Idempotency-Key"],
    )

    @app.middleware("http")
    async def security_and_limits_middleware(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        content_length = request.headers.get("content-length")
        if content_length:
            try:
                if int(content_length) > settings.max_request_bytes:
                    return JSONResponse(
                        status_code=413,
                        content={"detail": "Ukuran payload permintaan melebihi batas maksimum."},
                    )
            except ValueError:
                return JSONResponse(
                    status_code=400,
                    content={"detail": "Header Content-Length tidak valid."},
                )

        if request.method in {"POST", "DELETE"} and request.url.path.startswith("/api/"):
            client_ip = request.client.host if request.client else "unknown"
            allowed, retry_after = rate_limiter.allow(client_ip)
            if not allowed:
                return JSONResponse(
                    status_code=429,
                    headers={"Retry-After": str(retry_after)},
                    content={
                        "detail": "Terlalu banyak permintaan dalam waktu singkat. Coba lagi beberapa detik lagi."
                    },
                )

        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()"
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        messages = [err.get("msg", "Input tidak valid.") for err in exc.errors()]
        return JSONResponse(
            status_code=422,
            content={
                "detail": "Validasi input gagal.",
                "errors": messages[:5],
            },
        )

    @app.exception_handler(Exception)
    async def safe_global_exception_handler(
        _request: Request, exc: Exception
    ) -> JSONResponse:
        logger.exception("Kesalahan internal tidak terduga pada API FixIt: %s", type(exc).__name__)
        return JSONResponse(
            status_code=500,
            content={
                "detail": "Terjadi kesalahan internal saat memproses diagnosis. Silakan coba kembali."
            },
        )

    app.include_router(api_router)
    app.include_router(cloud_router)
    return app


app = create_app()
