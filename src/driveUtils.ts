import type { OmniSyncSettings } from "./types";

export function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  targetLower: string
): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === targetLower) return v;
  }
  return undefined;
}

/**
 * Builds an atomic binary `multipart/related` body combining JSON metadata + raw binary media
 * in a single HTTP request, eliminating 2-step 0-byte orphan files on network drops.
 */
export function buildMultipartRelatedBody(
  metadataJson: string,
  media: ArrayBuffer,
  boundary: string
): ArrayBuffer {
  const enc = new TextEncoder();
  const preamble = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const epilogue = enc.encode(`\r\n--${boundary}--`);
  const mediaBytes = new Uint8Array(media);

  const combined = new Uint8Array(
    preamble.byteLength + mediaBytes.byteLength + epilogue.byteLength
  );
  combined.set(preamble, 0);
  combined.set(mediaBytes, preamble.byteLength);
  combined.set(epilogue, preamble.byteLength + mediaBytes.byteLength);
  return combined.buffer;
}

export function normalizeRemoteRootSegments(remoteRootFolderName: string): string[] {
  const segments = (remoteRootFolderName ?? "")
    .split("/")
    .map((s) => s.trim().normalize("NFC"))
    .filter(Boolean);
  return segments.length > 0 ? segments : ["OmniSync-Obsidian"];
}

export function buildSyncScopeKey(settings: OmniSyncSettings, vaultName: string): string {
  const rootPath = normalizeRemoteRootSegments(settings.remoteRootFolderName).join("/");
  return `${settings.googleClientId.trim()}|${rootPath}|${vaultName.normalize("NFC")}`;
}

export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

export function parseRemoteMtime(modifiedTime?: string): number {
  if (!modifiedTime) return 0;
  const parsed = Date.parse(modifiedTime);
  return Number.isFinite(parsed) ? parsed : 0;
}
