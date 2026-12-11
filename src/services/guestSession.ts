import type {GuestSessionInfo} from '../types/fixit';

const DB_NAME = 'fixit_guest_vault_v1';
const KEY_STORE = 'vault_keys';
const SESSION_STORE = 'guest_sessions';
const KEY_ID = 'guest_aes_key';
const SESSION_ID = 'active_guest_device';

let memorySession: GuestSessionInfo | null = null;

function isExpired(expiresAt: string | undefined): boolean {
  if (!expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) && ms <= Date.now();
}

function isValidSessionInfo(val: unknown): val is GuestSessionInfo {
  if (!val || typeof val !== 'object') return false;
  const rec = val as Record<string, unknown>;
  return (
    typeof rec.device_id === 'string' &&
    rec.device_id.length > 0 &&
    typeof rec.guest_session_token === 'string' &&
    rec.guest_session_token.startsWith('fxt_guest_') &&
    typeof rec.realtime_topic === 'string' &&
    typeof rec.expires_at === 'string'
  );
}

function hasEncryptedIndexedDbSupport(): boolean {
  return (
    typeof indexedDB !== 'undefined' &&
    typeof crypto !== 'undefined' &&
    typeof crypto.subtle !== 'undefined'
  );
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) {
        db.createObjectStore(KEY_STORE);
      }
      if (!db.objectStoreNames.contains(SESSION_STORE)) {
        db.createObjectStore(SESSION_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open guest vault database'));
  });
}

function idbGet<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
  });
}

function idbPut(db: IDBDatabase, storeName: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('IndexedDB write failed'));
  });
}

function idbDelete(db: IDBDatabase, storeName: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('IndexedDB delete failed'));
  });
}

async function getOrCreateVaultKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await idbGet<CryptoKey>(db, KEY_STORE, KEY_ID);
  if (existing) {
    return existing;
  }
  const generated = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, [
    'encrypt',
    'decrypt',
  ]);
  await idbPut(db, KEY_STORE, KEY_ID, generated);
  return generated;
}

interface EncryptedVaultRecord {
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

export function getCachedGuestSession(): GuestSessionInfo | null {
  if (!memorySession || isExpired(memorySession.expires_at)) {
    memorySession = null;
    return null;
  }
  return memorySession;
}

export async function saveGuestSession(session: GuestSessionInfo): Promise<void> {
  memorySession = session;
  if (!hasEncryptedIndexedDbSupport()) {
    return;
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb();
    const key = await getOrCreateVaultKey(db);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(session));
    const ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, encoded);
    await idbPut(db, SESSION_STORE, SESSION_ID, {iv, ciphertext} satisfies EncryptedVaultRecord);
  } catch {
    // Non-fatal: in-memory session remains active for current tab
  } finally {
    db?.close();
  }
}

export async function loadGuestSession(): Promise<GuestSessionInfo | null> {
  if (memorySession) {
    if (isExpired(memorySession.expires_at)) {
      await clearGuestSession();
      return null;
    }
    return memorySession;
  }
  if (!hasEncryptedIndexedDbSupport()) {
    return null;
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb();
    const key = await idbGet<CryptoKey>(db, KEY_STORE, KEY_ID);
    const record = await idbGet<EncryptedVaultRecord>(db, SESSION_STORE, SESSION_ID);
    if (!key || !record?.iv || !record?.ciphertext) {
      return null;
    }
    const plaintext = await crypto.subtle.decrypt(
      {name: 'AES-GCM', iv: new Uint8Array(record.iv)},
      key,
      record.ciphertext,
    );
    const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
    if (!isValidSessionInfo(parsed) || isExpired(parsed.expires_at)) {
      await idbDelete(db, SESSION_STORE, SESSION_ID);
      memorySession = null;
      return null;
    }
    memorySession = parsed;
    return parsed;
  } catch {
    memorySession = null;
    return null;
  } finally {
    db?.close();
  }
}

export async function clearGuestSession(): Promise<void> {
  memorySession = null;
  if (!hasEncryptedIndexedDbSupport()) {
    return;
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb();
    await idbDelete(db, SESSION_STORE, SESSION_ID);
  } catch {
    // Non-fatal
  } finally {
    db?.close();
  }
}
