#!/usr/bin/env node
/**
 * Standalone Offline Recovery Decryptor for Omni GitDrive Sync (Zero dependencies, Node.js >= 18).
 *
 * Usage:
 *   node scripts/decrypt-backup.mjs <encrypted-vault-folder> <output-folder> <passphrase>
 *
 * Example:
 *   node scripts/decrypt-backup.mjs "./OmniSync-Obsidian/MyVault" "./RecoveredVault" "my-passphrase"
 */

import { webcrypto } from "crypto";
import fs from "fs";
import path from "path";

const MAGIC_V1 = new Uint8Array([0x00, 0x89, 0x4f, 0x4d, 0x4e, 0x49, 0x01, 0x00]);
const MAGIC_V2 = new Uint8Array([0x00, 0x89, 0x4f, 0x4d, 0x4e, 0x49, 0x02, 0x00]);
const SALT_LEN = 16;
const IV_LEN = 12;
const GCM_TAG_LEN = 16;
const HEADER_LEN = MAGIC_V1.length + SALT_LEN + IV_LEN;
const MIN_LEN = HEADER_LEN + GCM_TAG_LEN;
const PBKDF2_ITERATIONS = 100_000;

function matchesMagic(bytes, magic) {
  if (bytes.byteLength < MIN_LEN) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

async function deriveKey(password, salt) {
  const keyMaterial = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password.trim()),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return webcrypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );
}

async function decryptFileBytes(bytes, relCanonicalPath, password) {
  const isV2 = matchesMagic(bytes, MAGIC_V2);
  const isV1 = !isV2 && matchesMagic(bytes, MAGIC_V1);
  if (!isV1 && !isV2) {
    return bytes; // Already plaintext
  }

  const salt = bytes.subarray(MAGIC_V1.length, MAGIC_V1.length + SALT_LEN);
  const iv = bytes.subarray(MAGIC_V1.length + SALT_LEN, HEADER_LEN);
  const ciphertext = bytes.subarray(HEADER_LEN);
  const key = await deriveKey(password, salt);

  const additionalData = isV2
    ? new TextEncoder().encode(relCanonicalPath.replace(/\\/g, "/").normalize("NFC"))
    : undefined;

  const plain = await webcrypto.subtle.decrypt(
    { name: "AES-GCM", iv, ...(additionalData ? { additionalData } : {}) },
    key,
    ciphertext
  );
  return new Uint8Array(plain);
}

async function walkAndDecrypt(srcDir, outDir, rootSrcDir, password, stats) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const outPath = path.join(outDir, entry.name);
    if (entry.isDirectory()) {
      await walkAndDecrypt(srcPath, outPath, rootSrcDir, password, stats);
    } else if (entry.isFile()) {
      const relPath = path.relative(rootSrcDir, srcPath).replace(/\\/g, "/").normalize("NFC");
      const raw = new Uint8Array(fs.readFileSync(srcPath));
      try {
        const decrypted = await decryptFileBytes(raw, relPath, password);
        fs.writeFileSync(outPath, decrypted);
        stats.ok++;
      } catch (err) {
        stats.failed++;
        console.error(`Failed to decrypt ${relPath}: ${err.message}`);
      }
    }
  }
}

const [, , inputDir, outputDir, passphrase] = process.argv;
if (!inputDir || !outputDir || !passphrase) {
  console.error("Usage: node scripts/decrypt-backup.mjs <encrypted-folder> <output-folder> <passphrase>");
  process.exit(1);
}

const stats = { ok: 0, failed: 0 };
await walkAndDecrypt(path.resolve(inputDir), path.resolve(outputDir), path.resolve(inputDir), passphrase, stats);
console.log(`Recovery complete: ${stats.ok} file(s) recovered, ${stats.failed} failed.`);
if (stats.failed > 0) process.exit(1);
