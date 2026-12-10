const buckets = new Map<string, number[]>();

export function checkRateLimit(
  key: string,
  maxRequests = 30,
  windowMs = 60_000,
): {limited: boolean; retryAfterSeconds: number} {
  const now = Date.now();
  const cutoff = now - windowMs;

  if (buckets.size > 1000) {
    for (const [bucketKey, list] of buckets.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        buckets.delete(bucketKey);
      } else {
        buckets.set(bucketKey, fresh);
      }
    }
  }

  const timestamps = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (timestamps.length >= maxRequests) {
    const oldest = timestamps[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    buckets.set(key, timestamps);
    return {limited: true, retryAfterSeconds};
  }

  timestamps.push(now);
  buckets.set(key, timestamps);
  return {limited: false, retryAfterSeconds: 0};
}

export function clientRateKey(req: Request, prefix: string): string {
  const forwarded = req.headers.get('x-forwarded-for') ?? '';
  const ip = forwarded.split(',')[0]?.trim() || 'unknown';
  return `${prefix}:${ip}`;
}
