import type { Env } from "./env.ts";

/**
 * AES-256-GCM for stored credentials (docs/tech-spec.md, "Encryption").
 *
 * - The key comes from a Workers secret named `TOKEN_KEY_<key_id>`, base64 of 32 bytes.
 *   The `key_id` is stored beside every ciphertext, so keys rotate: new writes use the
 *   highest key id present, old rows keep the id they were written with.
 * - A fresh random 96-bit IV for every write.
 * - The member's user id is the additional authenticated data. A ciphertext copied into
 *   another member's row does not decrypt (A22), and the failure is a crypto failure, not
 *   a comparison someone could get wrong.
 * - Plain values are never logged and never returned by a route.
 */

export interface SealedValue {
  ciphertext: string;
  iv: string;
  key_id: string;
}

export class CryptoUnavailableError extends Error {
  constructor() {
    super("no token key is configured");
    this.name = "CryptoUnavailableError";
  }
}

export class DecryptFailedError extends Error {
  constructor() {
    super("stored value does not decrypt with this member's key");
    this.name = "DecryptFailedError";
  }
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The configured key ids, newest first. */
function keyIds(env: Env): string[] {
  const ids: { id: string; order: number }[] = [];
  for (const [name, value] of Object.entries(env as unknown as Record<string, unknown>)) {
    const match = /^TOKEN_KEY_(\d+)$/.exec(name);
    if (match === null) continue;
    if (typeof value !== "string" || value.trim() === "") continue;
    ids.push({ id: match[1] ?? "", order: Number.parseInt(match[1] ?? "0", 10) });
  }
  return ids.sort((a, b) => b.order - a.order).map((entry) => entry.id);
}

/**
 * @param {Env} env
 * @param {string | null} keyId null selects the newest key (new writes)
 */
async function importKey(env: Env, keyId: string | null): Promise<{ key: CryptoKey; keyId: string }> {
  const ids = keyIds(env);
  const chosen = keyId ?? ids[0];
  if (chosen === undefined) throw new CryptoUnavailableError();

  const secret = (env as unknown as Record<string, string | undefined>)[`TOKEN_KEY_${chosen}`];
  if (typeof secret !== "string" || secret.trim() === "") throw new CryptoUnavailableError();

  const raw = base64ToBytes(secret.trim());
  if (raw.length !== 32) throw new CryptoUnavailableError();

  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  return { key, keyId: chosen };
}

/**
 * Seal a plaintext for one member. `userId` is the additional authenticated data.
 * @param {Env} env
 * @param {string} userId
 * @param {string} plaintext
 * @returns {Promise<SealedValue>}
 */
export async function sealForMember(env: Env, userId: string, plaintext: string): Promise<SealedValue> {
  const { key, keyId } = await importKey(env, null);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(userId) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return {
    ciphertext: bytesToBase64(new Uint8Array(sealed)),
    iv: bytesToBase64(iv),
    key_id: keyId,
  };
}

/**
 * Open a sealed value for one member. Throws DecryptFailedError when the key is missing,
 * the ciphertext belongs to someone else, or the bytes were tampered with - all three are
 * the same answer on purpose.
 * @param {Env} env
 * @param {string} userId
 * @param {{ ciphertext: unknown, iv: unknown, key_id: unknown }} row
 * @returns {Promise<string>}
 */
export async function openForMember(
  env: Env,
  userId: string,
  row: { ciphertext: unknown; iv: unknown; key_id: unknown },
): Promise<string> {
  if (typeof row.ciphertext !== "string" || typeof row.iv !== "string" || typeof row.key_id !== "string") {
    throw new DecryptFailedError();
  }
  let key: CryptoKey;
  try {
    ({ key } = await importKey(env, row.key_id));
  } catch {
    throw new DecryptFailedError();
  }
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64ToBytes(row.iv),
        additionalData: new TextEncoder().encode(userId),
      },
      key,
      base64ToBytes(row.ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new DecryptFailedError();
  }
}

/** A random base64url string, `bytes` long. Used for session ids, tokens and state nonces. */
export function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return bytesToBase64(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** SHA-256 as lowercase hex. Session ids and API tokens are stored only as this. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison, for the OAuth state and any other shared secret. */
export function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/* --------------------------------------------------------------------------- */
/* FEAT-PDC (D26): a pod's own secret                                          */
/* --------------------------------------------------------------------------- */
/*
 * The pod's Discord webhook is sealed the same way a member's is, with the pod's id as the
 * additional authenticated data - prefixed so it can never collide with a member id - so a
 * ciphertext copied into another pod's row fails to open, exactly as it does for a member (A22).
 */

function podAad(spaceId: string): string {
  return `pod:${spaceId}`;
}

/** Seal a plaintext for one pod (D26). */
export async function sealForPod(env: Env, spaceId: string, plaintext: string): Promise<SealedValue> {
  const { key, keyId } = await importKey(env, null);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(podAad(spaceId)) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return {
    ciphertext: bytesToBase64(new Uint8Array(sealed)),
    iv: bytesToBase64(iv),
    key_id: keyId,
  };
}

/** Open a value sealed for one pod. Any failure is DecryptFailedError, never a detail. */
export async function openForPod(
  env: Env,
  spaceId: string,
  row: { ciphertext: unknown; iv: unknown; key_id: unknown },
): Promise<string> {
  if (typeof row.ciphertext !== "string" || typeof row.iv !== "string" || typeof row.key_id !== "string") {
    throw new DecryptFailedError();
  }
  let key: CryptoKey;
  try {
    ({ key } = await importKey(env, row.key_id));
  } catch {
    throw new DecryptFailedError();
  }
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64ToBytes(row.iv),
        additionalData: new TextEncoder().encode(podAad(spaceId)),
      },
      key,
      base64ToBytes(row.ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new DecryptFailedError();
  }
}
