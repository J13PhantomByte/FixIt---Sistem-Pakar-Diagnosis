const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generatePairingCode(length = 8): string {
  const randomBytes = new Uint8Array(length);
  crypto.getRandomValues(randomBytes);
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += PAIRING_ALPHABET[randomBytes[i] % PAIRING_ALPHABET.length];
  }
  return code;
}

export function generatePrefixedToken(prefix: string, byteLength = 32): string {
  const randomBytes = new Uint8Array(byteLength);
  crypto.getRandomValues(randomBytes);
  let binary = '';
  for (const byte of randomBytes) {
    binary += String.fromCharCode(byte);
  }
  const base64Url = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${prefix}${base64Url}`;
}

export function generateDeviceToken(): string {
  return generatePrefixedToken('fxt_dev_', 32);
}

export function generateClaimToken(): string {
  return generatePrefixedToken('fxt_claim_', 32);
}

export function generateGuestSessionToken(): string {
  return generatePrefixedToken('fxt_guest_', 32);
}

export function generateRealtimeTopic(): string {
  return generatePrefixedToken('fixit_rt_', 24);
}

export async function sha256Hex(rawValue: string, usePepper = false): Promise<string> {
  const pepper = usePepper ? (Deno.env.get('FIXIT_TOKEN_PEPPER') ?? '') : '';
  const data = new TextEncoder().encode(`${pepper}:${rawValue}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
