/**
 * Native Web Crypto API End-to-End Encryption (AES-256-GCM + PBKDF2-SHA256) and SHA-256 hashing.
 *
 * Binary envelope format:
 *   [8-byte non-UTF8 signature: 0x00 0x89 'O' 'M' 'N' 'I' 0x01 0x00]
 *   [16-byte random salt]
 *   [12-byte random IV]
 *   [AES-256-GCM ciphertext + 16-byte authentication tag]
 *
 * Starting with 0x00 0x89 guarantees the header is invalid UTF-8 (just like PNG's 0x89 signature),
 * so no plaintext Markdown, JSON, CSS, or JS file starting with "OMNI" can ever collide with it.
 */

const MAGIC_V1 = new Uint8Array([0x00, 0x89, 0x4f, 0x4d, 0x4e, 0x49, 0x01, 0x00]);
const MAGIC_V2 = new Uint8Array([0x00, 0x89, 0x4f, 0x4d, 0x4e, 0x49, 0x02, 0x00]);
const SALT_LEN = 16;
const IV_LEN = 12;
const GCM_TAG_LEN = 16;
const HEADER_LEN = MAGIC_V1.length + SALT_LEN + IV_LEN;
export const E2EE_OVERHEAD_BYTES = HEADER_LEN + GCM_TAG_LEN; // 52 bytes
const PBKDF2_ITERATIONS = 100_000;

function matchesMagic(header: Uint8Array, magic: Uint8Array): boolean {
  for (let i = 0; i < magic.length; i++) {
    if (header[i] !== magic[i]) return false;
  }
  return true;
}

function normalizePassword(password: string): string {
  return (password ?? "").trim();
}

async function deriveKey(normalizedPassword: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(normalizedPassword),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export function isEncryptedBuffer(data: ArrayBuffer): boolean {
  if (data.byteLength < E2EE_OVERHEAD_BYTES) return false;
  const header = new Uint8Array(data, 0, MAGIC_V1.length);
  return matchesMagic(header, MAGIC_V1) || matchesMagic(header, MAGIC_V2);
}

export async function encryptBuffer(
  plaintext: ArrayBuffer,
  password: string,
  aadPath?: string
): Promise<ArrayBuffer> {
  const cleanPw = normalizePassword(password);
  if (!cleanPw) {
    throw new Error("Encryption password cannot be empty when E2EE is enabled.");
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const key = await deriveKey(cleanPw, salt);
  const useV2 = Boolean(aadPath);
  const magic = useV2 ? MAGIC_V2 : MAGIC_V1;
  const additionalData = useV2 ? new TextEncoder().encode(aadPath) : undefined;

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: iv as BufferSource,
        ...(additionalData ? { additionalData: additionalData as BufferSource } : {}),
      },
      key,
      plaintext
    )
  );

  const out = new Uint8Array(HEADER_LEN + ciphertext.byteLength);
  out.set(magic, 0);
  out.set(salt, magic.length);
  out.set(iv, magic.length + SALT_LEN);
  out.set(ciphertext, HEADER_LEN);
  return out.buffer;
}

export async function decryptBuffer(
  encrypted: ArrayBuffer,
  password: string,
  expectedAadPath?: string
): Promise<ArrayBuffer> {
  const cleanPw = normalizePassword(password);
  if (!cleanPw) {
    throw new Error("Decryption password cannot be empty.");
  }
  if (!isEncryptedBuffer(encrypted)) {
    throw new Error("Data is not in valid OmniSync encrypted format.");
  }
  // Use zero-copy subarray views to avoid tripling peak memory on mobile WebViews
  const bytes = new Uint8Array(encrypted);
  const header = bytes.subarray(0, MAGIC_V1.length);
  const isV2 = matchesMagic(header, MAGIC_V2);
  if (isV2 && !expectedAadPath) {
    throw new Error(
      "E2EE decryption failed: missing canonical path binding for V2 ciphertext."
    );
  }
  const salt = bytes.subarray(MAGIC_V1.length, MAGIC_V1.length + SALT_LEN);
  const iv = bytes.subarray(MAGIC_V1.length + SALT_LEN, HEADER_LEN);
  const ciphertext = bytes.subarray(HEADER_LEN);
  const additionalData = isV2 ? new TextEncoder().encode(expectedAadPath) : undefined;

  const key = await deriveKey(cleanPw, salt);
  try {
    return await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv as BufferSource,
        ...(additionalData ? { additionalData: additionalData as BufferSource } : {}),
      },
      key,
      ciphertext
    );
  } catch {
    throw new Error(
      isV2
        ? "E2EE decryption failed: wrong encryption password, path mismatch, or corrupted remote file."
        : "E2EE decryption failed: wrong encryption password or corrupted remote file."
    );
  }
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes a non-reversible 16-hex-char key identifier so OmniSync knows when E2EE was toggled
 * or the password changed, automatically re-encrypting existing remote files on the next sync.
 */
export async function computeEncryptionKeyId(
  encryptionEnabled: boolean,
  password: string
): Promise<string> {
  if (!encryptionEnabled) return "plain";
  const cleanPw = normalizePassword(password);
  if (!cleanPw) return "plain";
  const full = await sha256Hex(
    new TextEncoder().encode(`omnisync-e2ee-key-id:v1:${cleanPw}`).buffer
  );
  return `e2ee-${full.slice(0, 16)}`;
}

export interface DeviceTransferBundle {
  v: 1;
  cid: string;
  cs: string;
  rt: string;
  root: string;
  e2ee: boolean;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function isPinProtectedBundle(code: string): boolean {
  return code.trim().startsWith("OMNISYNC2:");
}

export async function encodeTransferBundle(
  bundle: DeviceTransferBundle,
  transferPin = ""
): Promise<string> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(bundle));
  const cleanPin = (transferPin ?? "").trim();
  if (!cleanPin) {
    return `OMNISYNC1:${bytesToBase64(jsonBytes)}`;
  }
  const encrypted = await encryptBuffer(jsonBytes.buffer, cleanPin, "omnisync-setup-bundle-v2");
  return `OMNISYNC2:${bytesToBase64(new Uint8Array(encrypted))}`;
}

export async function decodeTransferBundle(
  code: string,
  transferPin = ""
): Promise<DeviceTransferBundle> {
  const trimmed = code.trim();
  let jsonBytes: Uint8Array;

  if (trimmed.startsWith("OMNISYNC2:")) {
    const cleanPin = (transferPin ?? "").trim();
    if (!cleanPin) {
      throw new Error("This setup bundle is PIN-protected. Enter the Transfer PIN first.");
    }
    const encryptedBytes = base64ToBytes(trimmed.slice("OMNISYNC2:".length));
    const plain = await decryptBuffer(
      encryptedBytes.buffer as ArrayBuffer,
      cleanPin,
      "omnisync-setup-bundle-v2"
    );
    jsonBytes = new Uint8Array(plain);
  } else if (trimmed.startsWith("OMNISYNC1:")) {
    jsonBytes = base64ToBytes(trimmed.slice("OMNISYNC1:".length));
  } else {
    throw new Error("Invalid setup bundle format (must start with OMNISYNC1: or OMNISYNC2:).");
  }

  const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as Partial<DeviceTransferBundle>;
  if (parsed.v !== 1 || !parsed.cid || !parsed.rt) {
    throw new Error("Incomplete setup bundle.");
  }
  return {
    v: 1,
    cid: parsed.cid,
    cs: parsed.cs ?? "",
    rt: parsed.rt,
    root: parsed.root ?? "OmniSync-Obsidian",
    e2ee: Boolean(parsed.e2ee),
  };
}
