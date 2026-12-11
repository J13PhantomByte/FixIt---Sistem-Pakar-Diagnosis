const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const MAX_BODY_BYTES = 256 * 1024;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function cleanText(value: unknown, maxLength: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLength);
}

export async function readJsonBody(
  req: Request,
): Promise<{ok: true; data: Record<string, unknown>} | {ok: false; status: number; detail: string}> {
  const contentLength = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return {ok: false, status: 413, detail: 'Ukuran payload melebihi batas maksimum.'};
  }

  let rawText = '';
  try {
    rawText = await req.text();
  } catch {
    return {ok: false, status: 400, detail: 'Gagal membaca isi permintaan.'};
  }

  if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
    return {ok: false, status: 413, detail: 'Ukuran payload melebihi batas maksimum.'};
  }

  if (!rawText.trim()) {
    return {ok: true, data: {}};
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {ok: false, status: 400, detail: 'Payload harus berupa objek JSON.'};
    }
    return {ok: true, data: parsed as Record<string, unknown>};
  } catch {
    return {ok: false, status: 400, detail: 'Format JSON tidak valid.'};
  }
}

const TELEMETRY_KEYS = [
  'collected_at',
  'agent_version',
  'cpu',
  'ram',
  'storage',
  'gpu',
  'battery',
  'network',
  'system',
] as const;

export function sanitizeTelemetrySnapshot(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const key of TELEMETRY_KEYS) {
    if (source[key] !== undefined) {
      cleaned[key] = source[key];
    }
  }
  if (!cleaned.cpu && !cleaned.ram && !cleaned.storage && !cleaned.system) {
    return null;
  }
  try {
    const serialized = JSON.stringify(cleaned);
    if (serialized.length > 32 * 1024) {
      return null;
    }
  } catch {
    return null;
  }
  return cleaned;
}
