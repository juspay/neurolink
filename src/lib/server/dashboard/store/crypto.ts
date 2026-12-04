/**
 * Encryption at rest for the provider keys users store, and the HMAC behind
 * the dashboard's cookies. Both keys derive from `NEUROLINK_DASHBOARD_SECRET`
 * through HKDF with distinct `info` labels, so the cookie signer can never be
 * turned into the key-encryption key or the other way round.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const HKDF_SALT = "neurolink-dashboard";
const AES_KEY_INFO = "user-keys-aes-256-gcm";
const COOKIE_HMAC_INFO = "cookie-hmac-sha256";
const APP_TOKEN_HMAC_INFO = "app-token-hmac-sha256";
const AES_ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

function derive(secret: string, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, info, 32));
}

/** The AES-256-GCM key that encrypts stored provider keys. */
export function deriveKeyEncryptionKey(secret: string): Buffer {
  return derive(secret, AES_KEY_INFO);
}

/** The HMAC-SHA256 key that signs the session and OIDC cookies. */
export function deriveCookieKey(secret: string): Buffer {
  return derive(secret, COOKIE_HMAC_INFO);
}

/** The HMAC-SHA256 key that signs app access tokens (distinct from the cookie key). */
export function deriveAppTokenKey(secret: string): Buffer {
  return derive(secret, APP_TOKEN_HMAC_INFO);
}

/** SHA-256 of a token, hex: the only form the store keeps of a code or token. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** AES-256-GCM; every field base64, a fresh 96-bit IV per call. */
export function encryptSecret(
  key: Buffer,
  plaintext: string,
): { ciphertext: string; iv: string; tag: string } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(AES_ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

/** The inverse of `encryptSecret`; `null` when the tag does not verify. */
export function decryptSecret(
  key: Buffer,
  record: { ciphertext: string; iv: string; tag: string },
): string | null {
  try {
    const decipher = createDecipheriv(
      AES_ALGORITHM,
      key,
      Buffer.from(record.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    return null;
  }
}

/** `<value>.<base64url hmac>`; `value` must not contain a `.`. */
export function signValue(key: Buffer, value: string): string {
  const mac = createHmac("sha256", key).update(value).digest("base64url");
  return `${value}.${mac}`;
}

/** The value a `signValue()` output carries, or `null` when the signature is wrong. */
export function verifySignedValue(key: Buffer, signed: string): string | null {
  const dot = signed.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const value = signed.slice(0, dot);
  const presented = Buffer.from(signed.slice(dot + 1), "base64url");
  const expected = createHmac("sha256", key).update(value).digest();
  if (
    presented.length !== expected.length ||
    !timingSafeEqual(presented, expected)
  ) {
    return null;
  }
  return value;
}

/** Random, URL-safe, `bytes` of entropy. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
