const DEFAULT_ALLOWED_ORIGINS = [
  'https://fixit-ten-orcin.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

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

  // Non-browser clients (e.g. Windows .exe Diagnostic Agent) do not send an Origin header.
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
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Idempotency-Key, apikey, x-client-info',
      'Access-Control-Max-Age': '600',
    },
  };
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
