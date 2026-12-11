const DEFAULT_ALLOWED_ORIGINS = ['https://fixit-sistem-pakar-diagnosis.vercel.app'];

export function getAllowedOrigins(): Set<string> {
  const raw = Deno.env.get('FIXIT_ALLOWED_ORIGINS') ?? '';
  const configured = raw
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured]);
}

export function buildCorsHeaders(req: Request): {
  allowed: boolean;
  headers: Record<string, string>;
} {
  const origin = req.headers.get('origin')?.trim().replace(/\/+$/, '') ?? '';
  const baseSecurityHeaders: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };

  // Non-browser clients (Windows .exe Diagnostic Agent) do not send an Origin header.
  if (!origin) {
    return {allowed: true, headers: baseSecurityHeaders};
  }

  const allowedOrigins = getAllowedOrigins();
  if (!allowedOrigins.has(origin)) {
    return {allowed: false, headers: baseSecurityHeaders};
  }

  return {
    allowed: true,
    headers: {
      ...baseSecurityHeaders,
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'Authorization, Content-Type, X-Idempotency-Key, X-Guest-Session, X-Correlation-Id, apikey, x-client-info',
      'Access-Control-Max-Age': '600',
    },
  };
}

export function getCorrelationId(req: Request): string {
  const raw = (req.headers.get('x-correlation-id') ?? '').trim();
  if (raw && /^[A-Za-z0-9_.-]{6,64}$/.test(raw)) {
    return raw;
  }
  return `req_${crypto.randomUUID().slice(0, 12)}`;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  corsHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

export function jsonError(
  status: number,
  detail: string,
  corsHeaders: Record<string, string> = {},
): Response {
  return jsonResponse({detail}, status, corsHeaders);
}

export function optionASuccess<T>(
  data: T,
  status = 200,
  corsHeaders: Record<string, string> = {},
  correlationId?: string,
): Response {
  return jsonResponse(
    {
      success: true,
      data,
      meta: {
        schema_version: '1.0',
        correlation_id: correlationId ?? `req_${crypto.randomUUID().slice(0, 12)}`,
        timestamp: new Date().toISOString(),
      },
    },
    status,
    corsHeaders,
  );
}

export function optionAError(
  status: number,
  code: string,
  message: string,
  corsHeaders: Record<string, string> = {},
  correlationId?: string,
): Response {
  return jsonResponse(
    {
      success: false,
      error: {
        code,
        message,
      },
      detail: message,
      meta: {
        schema_version: '1.0',
        correlation_id: correlationId ?? `req_${crypto.randomUUID().slice(0, 12)}`,
        timestamp: new Date().toISOString(),
      },
    },
    status,
    corsHeaders,
  );
}

export function handlePreflight(req: Request): Response | null {
  const cors = buildCorsHeaders(req);
  if (req.method === 'OPTIONS') {
    if (!cors.allowed) {
      return jsonError(403, 'Origin tidak diizinkan mengakses endpoint ini.', cors.headers);
    }
    return new Response(null, {status: 204, headers: cors.headers});
  }
  if (!cors.allowed) {
    return jsonError(403, 'Origin tidak diizinkan mengakses endpoint ini.', cors.headers);
  }
  return null;
}
