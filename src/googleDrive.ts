import {
  Platform,
  requestUrl,
  type DataAdapter,
  type RequestUrlParam,
  type RequestUrlResponse,
} from "obsidian";
import {
  computeEncryptionKeyId,
  decryptBuffer,
  E2EE_OVERHEAD_BYTES,
  encryptBuffer,
  isEncryptedBuffer,
  sha256Hex,
} from "./crypto";
import type {
  OmniSyncSettings,
  SyncFileRecord,
  SyncIndexData,
  SyncSummary,
  VaultFileOperations,
} from "./types";
import {
  buildConflictPath,
  CANONICAL_CONFIG_DIR,
  hasUnsafeRemoteName,
  scanLocalVault,
  shouldSyncFolder,
  shouldSyncPath,
  toLocalPath,
  validatePortablePath,
} from "./vaultScanner";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DEFAULT_REDIRECT_URI = "http://127.0.0.1";

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
}

interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  parents?: string[];
  appProperties?: Record<string, string>;
}

interface RemoteFileEntry {
  id: string;
  mtime: number;
  size: number;
  duplicateIds: string[];
}

interface RemoteScanResult {
  files: Map<string, RemoteFileEntry>;
  folders: Map<string, string>; // canonical NFC folder path -> remote folder ID
  caseCollisions: Set<string>; // lowercased canonical paths with simultaneous remote case collisions
  collisionWarnings: string[];
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function getHeaderCaseInsensitive(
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

export async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const rand = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = base64UrlEncode(rand);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier)
  );
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function generateOAuthState(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

export function buildGoogleAuthUrl(
  clientId: string,
  redirectUri = DEFAULT_REDIRECT_URI,
  codeChallenge?: string,
  state?: string
): string {
  const params = new URLSearchParams({
    client_id: clientId.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: DRIVE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    ...(codeChallenge
      ? { code_challenge: codeChallenge, code_challenge_method: "S256" }
      : {}),
    ...(state ? { state } : {}),
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export function extractAuthCode(input: string): string {
  const trimmed = input.trim().replace(/^["']+|["']+$/g, "").trim();
  if (!trimmed) return "";

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const err = url.searchParams.get("error");
      if (err) {
        throw new Error(`Google authorization denied: ${err}`);
      }
      const code = url.searchParams.get("code");
      if (code) return code.trim();
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Google authorization denied:")) {
        throw e;
      }
    }
  }

  if (trimmed.startsWith("?") || /(?:^|&)code=/.test(trimmed) || /(?:^|&)error=/.test(trimmed)) {
    const qs = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
    const params = new URLSearchParams(qs);
    const err = params.get("error");
    if (err) {
      throw new Error(`Google authorization denied: ${err}`);
    }
    const code = params.get("code");
    if (code) return code.trim();
  }

  // Only URL-decode if the raw pasted code looks URL-encoded for an auth code prefix (e.g., 4%2F...)
  if (/^4%2F/i.test(trimmed) && /%[0-9A-Fa-f]{2}/.test(trimmed)) {
    try {
      return decodeURIComponent(trimmed).trim();
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

export async function exchangeGoogleAuthCode(
  clientId: string,
  clientSecret: string,
  rawCodeOrUrl: string,
  redirectUri = DEFAULT_REDIRECT_URI,
  codeVerifier?: string
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const code = extractAuthCode(rawCodeOrUrl);
  if (!code) {
    throw new Error("Authorization code is empty.");
  }

  const body = new URLSearchParams({
    code,
    client_id: clientId.trim(),
    client_secret: clientSecret.trim(),
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  }).toString();

  const res = await requestUrl({
    url: GOOGLE_TOKEN_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    throw: false,
  });

  if (res.status !== 200) {
    throw new Error(`Google OAuth exchange failed (${res.status}): ${res.text}`);
  }

  const data = res.json as OAuthTokenResponse;
  if (!data || typeof data.access_token !== "string") {
    throw new Error("Invalid Google OAuth token response.");
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
    expiresAt: Date.now() + (Number(data.expires_in ?? 3600) - 60) * 1000,
  };
}

let activeLoopbackCancel: (() => void) | null = null;

export function cancelActiveDesktopLoopbackOAuth(): void {
  if (activeLoopbackCancel) {
    activeLoopbackCancel();
    activeLoopbackCancel = null;
  }
}

/**
 * Starts a temporary 2-minute loopback HTTP server on Desktop (`127.0.0.1:<ephemeral-port>`),
 * automatically closing any previous pending loopback listener if clicked twice.
 */
export async function runDesktopLoopbackOAuth(
  clientId: string,
  clientSecret: string
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  if (!Platform.isDesktopApp) {
    throw new Error("Loopback OAuth server is only supported on Desktop.");
  }
  cancelActiveDesktopLoopbackOAuth();

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const expectedState = generateOAuthState();
  const req = (window as unknown as { require?: (id: string) => unknown }).require;
  if (typeof req !== "function") {
    throw new Error("Loopback OAuth server is only supported on Obsidian Desktop.");
  }
  const http = req("http") as typeof import("http");

  return new Promise((resolve, reject) => {
    let settled = false;
    const sockets = new Set<import("net").Socket>();

    const cleanupServer = () => {
      window.clearTimeout(timer);
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
          // Ignore socket destroy errors
        }
      }
      sockets.clear();
      try {
        server.close();
      } catch {
        // Ignore close errors
      }
      if (activeLoopbackCancel === cancelSelf) {
        activeLoopbackCancel = null;
      }
    };

    const cancelSelf = () => {
      if (!settled) {
        settled = true;
        cleanupServer();
        reject(new Error("Previous sign-in attempt was replaced by a new sign-in request."));
      }
    };
    activeLoopbackCancel = cancelSelf;

    const server = http.createServer((req, res) => {
      void (async () => {
      try {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        const errParam = reqUrl.searchParams.get("error");
        const code = reqUrl.searchParams.get("code");
        const returnedState = reqUrl.searchParams.get("state");

        if (errParam) {
          res.writeHead(400, {
            "Content-Type": "text/html; charset=utf-8",
            Connection: "close",
          });
          res.end("<h3>Google authorization was cancelled or denied. You may close this tab.</h3>");
          if (!settled) {
            settled = true;
            cleanupServer();
            const hint =
              errParam === "redirect_uri_mismatch"
                ? " (Make sure your Google Cloud OAuth Client ID is type 'Desktop app', not 'Web application'.)"
                : "";
            reject(new Error(`Google OAuth denied: ${errParam}${hint}`));
          }
          return;
        }

        if (!code) {
          res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
          res.end("Waiting for Google OAuth callback...");
          return;
        }

        if (returnedState !== expectedState) {
          res.writeHead(400, {
            "Content-Type": "text/html; charset=utf-8",
            Connection: "close",
          });
          res.end("<h3>Invalid OAuth state parameter. Please restart sign-in from Obsidian.</h3>");
          if (!settled) {
            settled = true;
            cleanupServer();
            reject(new Error("Google OAuth state mismatch (CSRF check failed)."));
          }
          return;
        }

        if (!settled) {
          settled = true;
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : 80;
          const redirectUri = `http://127.0.0.1:${port}`;
          let tokens: { accessToken: string; refreshToken: string; expiresAt: number };
          try {
            tokens = await exchangeGoogleAuthCode(
              clientId,
              clientSecret,
              code,
              redirectUri,
              codeVerifier
            );
          } catch (exchangeErr) {
            res.writeHead(500, {
              "Content-Type": "text/html; charset=utf-8",
              Connection: "close",
            });
            res.end(
              "<h3>Google sign-in failed while exchanging authorization code. Check your Client Secret in Obsidian.</h3>"
            );
            cleanupServer();
            reject(exchangeErr instanceof Error ? exchangeErr : new Error(String(exchangeErr)));
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            Connection: "close",
          });
          res.end(
            "<h3>Connected to Google Drive! You can close this browser tab and return to Obsidian.</h3>"
          );
          cleanupServer();
          resolve(tokens);
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanupServer();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      })();
    });

    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanupServer();
        reject(new Error("Google sign-in timed out after 2 minutes."));
      }
    }, 120_000);

    server.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanupServer();
        reject(err);
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        settled = true;
        cleanupServer();
        reject(new Error("Could not bind local loopback OAuth port."));
        return;
      }
      const redirectUri = `http://127.0.0.1:${addr.port}`;
      const authUrl = buildGoogleAuthUrl(clientId, redirectUri, codeChallenge, expectedState);
      try {
        window.open(authUrl, "_blank");
      } catch (openErr) {
        if (!settled) {
          settled = true;
          cleanupServer();
          reject(openErr instanceof Error ? openErr : new Error("Failed to open browser window."));
        }
      }
    });
  });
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

async function runWithConcurrency<T>(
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

function parseRemoteMtime(modifiedTime?: string): number {
  if (!modifiedTime) return 0;
  const parsed = Date.parse(modifiedTime);
  return Number.isFinite(parsed) ? parsed : 0;
}

export class GoogleDriveSyncClient {
  private folderPromiseCache = new Map<string, Promise<string>>();
  private localDirPromiseCache = new Map<string, Promise<void>>();
  private refreshPromise: Promise<string> | null = null;

  constructor(
    private settings: OmniSyncSettings,
    private vaultName: string,
    private syncIndexData: SyncIndexData,
    private saveSettings: () => Promise<void>,
    private saveSyncIndex: (data: SyncIndexData) => Promise<void>,
    private ownPluginFolder = "omnisync",
    private vaultOps?: VaultFileOperations
  ) {}

  private validateE2eeSettings(): void {
    if (this.settings.encryptionEnabled && !this.settings.encryptionPassword.trim()) {
      throw new Error(
        "E2EE is enabled, but the encryption password is empty. Enter an encryption password or disable E2EE before syncing."
      );
    }
  }

  private async ensureAccessToken(forceRefresh = false): Promise<string> {
    if (
      !forceRefresh &&
      this.settings.googleAccessToken &&
      Date.now() < this.settings.googleTokenExpiresAt
    ) {
      return this.settings.googleAccessToken;
    }

    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      try {
        if (!this.settings.googleRefreshToken) {
          throw new Error(
            "Google Drive is not connected. Please authorize in settings."
          );
        }

        const body = new URLSearchParams({
          client_id: this.settings.googleClientId.trim(),
          client_secret: this.settings.googleClientSecret.trim(),
          refresh_token: this.settings.googleRefreshToken.trim(),
          grant_type: "refresh_token",
        }).toString();

        let res: RequestUrlResponse | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
          res = await requestUrl({
            url: GOOGLE_TOKEN_URL,
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
            throw: false,
          });
          if (res.status < 500 || attempt === 2) break;
          await sleep(400 * Math.pow(2, attempt));
        }

        if (!res || res.status !== 200) {
          const text = res?.text ?? "";
          if (text.includes("invalid_grant")) {
            throw new Error(
              "Google refresh token expired or was revoked (invalid_grant). Please reconnect in settings. Tip: set your Google Cloud OAuth consent screen to 'In production' so tokens do not expire after 7 days."
            );
          }
          throw new Error(`Failed to refresh Google token (${res?.status ?? 0}): ${text}`);
        }

        const data = res.json as OAuthTokenResponse;
        if (!data || typeof data.access_token !== "string") {
          throw new Error(
            "Invalid OAuth token response (check Wi-Fi / captive portal connection)."
          );
        }

        this.settings.googleAccessToken = data.access_token;
        if (typeof data.refresh_token === "string" && data.refresh_token) {
          this.settings.googleRefreshToken = data.refresh_token;
        }
        this.settings.googleTokenExpiresAt =
          Date.now() + (Number(data.expires_in ?? 3600) - 60) * 1000;
        await this.saveSettings();
        return this.settings.googleAccessToken;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  private async requestWithRetry(
    buildParam: (token: string) => RequestUrlParam,
    maxAttempts = 3
  ): Promise<RequestUrlResponse> {
    let refreshedOn401 = false;
    let lastErr: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const token = await this.ensureAccessToken(false);
        const res = await requestUrl({ ...buildParam(token), throw: false });

        if (res.status === 401 && !refreshedOn401) {
          refreshedOn401 = true;
          this.settings.googleAccessToken = "";
          await this.ensureAccessToken(true);
          attempt--;
          continue;
        }

        const isRateLimit =
          res.status === 429 ||
          (res.status === 403 &&
            (res.text.includes("userRateLimitExceeded") ||
              res.text.includes("rateLimitExceeded")));

        if (
          (isRateLimit || (res.status >= 500 && res.status <= 504)) &&
          attempt + 1 < maxAttempts
        ) {
          const retryHeader = Number(
            getHeaderCaseInsensitive(res.headers, "retry-after") ?? 0
          );
          const delayMs =
            retryHeader > 0 && retryHeader <= 15
              ? retryHeader * 1000
              : 400 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
          await sleep(delayMs);
          continue;
        }

        return res;
      } catch (err) {
        lastErr = err;
        if (attempt + 1 < maxAttempts) {
          await sleep(400 * Math.pow(2, attempt));
          continue;
        }
        throw err;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error("Network request failed");
  }

  private parseValidatedJson<T>(res: RequestUrlResponse, context: string): T {
    if (!res.text || !res.text.trim()) {
      throw new Error(
        `Empty response from Google Drive API during ${context} (check Wi-Fi / captive portal login).`
      );
    }
    try {
      const parsed: unknown = (res.json as unknown) ?? JSON.parse(res.text);
      if (!parsed || typeof parsed !== "object") {
        throw new Error("Response JSON is not an object");
      }
      return parsed as T;
    } catch {
      throw new Error(
        `Non-JSON response from Google Drive API during ${context} (check Wi-Fi / captive portal login).`
      );
    }
  }

  private async apiJson<T>(
    url: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    body?: string,
    contentType = "application/json"
  ): Promise<T> {
    const res = await this.requestWithRetry((token) => ({
      url,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": contentType } : {}),
      },
      body,
    }));

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Google Drive API error (${res.status}): ${res.text}`);
    }
    if (res.status === 204 || method === "DELETE") {
      return undefined as T;
    }
    return this.parseValidatedJson<T>(res, `${method} ${url}`);
  }

  private escapeQuery(val: string): string {
    return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  private findOrCreateFolder(name: string, parentId = "root"): Promise<string> {
    const normName = name.normalize("NFC");
    const cacheKey = `${parentId}/${normName}`;
    const existingPromise = this.folderPromiseCache.get(cacheKey);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      const q = `name = '${this.escapeQuery(normName)}' and mimeType = '${FOLDER_MIME}' and trashed = false and '${this.escapeQuery(parentId)}' in parents`;
      const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=files(id,name)&pageSize=1`;
      const list = await this.apiJson<{ files?: DriveFileItem[] }>(url);

      if (Array.isArray(list.files) && list.files.length > 0) {
        return list.files[0].id;
      }

      const created = await this.apiJson<DriveFileItem>(
        `${DRIVE_API_BASE}/files?fields=id`,
        "POST",
        JSON.stringify({
          name: normName,
          mimeType: FOLDER_MIME,
          parents: [parentId],
        })
      );
      if (!created.id) {
        throw new Error(`Failed to obtain folder ID for "${normName}".`);
      }
      return created.id;
    })();

    const guarded = promise.catch((err) => {
      this.folderPromiseCache.delete(cacheKey);
      throw err;
    });
    this.folderPromiseCache.set(cacheKey, guarded);
    return guarded;
  }

  private async getVaultRootFolderId(): Promise<string> {
    const rootSegments = normalizeRemoteRootSegments(this.settings.remoteRootFolderName);
    let currentParent = "root";
    for (const seg of rootSegments) {
      currentParent = await this.findOrCreateFolder(seg, currentParent);
    }
    return this.findOrCreateFolder(this.vaultName.normalize("NFC"), currentParent);
  }

  private async ensureParentFolders(
    vaultRootId: string,
    canonicalRelPath: string
  ): Promise<{ parentId: string; fileName: string }> {
    const parts = canonicalRelPath.split("/").filter(Boolean);
    const fileName = parts.pop()!;
    let currentParent = vaultRootId;
    for (const dir of parts) {
      currentParent = await this.findOrCreateFolder(dir, currentParent);
    }
    return { parentId: currentParent, fileName };
  }

  private async listAllRemoteItems(vaultRootId: string): Promise<RemoteScanResult> {
    const files = new Map<string, RemoteFileEntry>();
    const folders = new Map<string, string>();
    const seenLower = new Map<string, string>();
    const folderPathsLower = new Map<string, string>();
    const caseCollisions = new Set<string>();
    const collisionWarnings: string[] = [];

    const listSingleFolder = async (folderId: string): Promise<DriveFileItem[]> => {
      const all: DriveFileItem[] = [];
      let pageToken: string | undefined;
      do {
        const q = `'${this.escapeQuery(folderId)}' in parents and trashed = false`;
        const params = new URLSearchParams({
          q,
          fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size)",
          pageSize: "1000",
          ...(pageToken ? { pageToken } : {}),
        });
        const res = await this.apiJson<{
          nextPageToken?: string;
          files?: DriveFileItem[];
        }>(`${DRIVE_API_BASE}/files?${params.toString()}`);
        if (Array.isArray(res.files)) all.push(...res.files);
        pageToken = res.nextPageToken;
      } while (pageToken);
      return all;
    };

    let queue: Array<{ id: string; prefix: string }> = [{ id: vaultRootId, prefix: "" }];
    while (queue.length > 0) {
      const nextQueue: Array<{ id: string; prefix: string }> = [];
      await runWithConcurrency(queue, 4, async (entry) => {
        const children = await listSingleFolder(entry.id);
        for (const item of children) {
          const unsafeNameErr = hasUnsafeRemoteName(item.name);
          if (unsafeNameErr) {
            collisionWarnings.push(
              `Skipped unsafe remote Drive item in "${entry.prefix || "/"}": ${unsafeNameErr}`
            );
            continue;
          }

          const normName = item.name.normalize("NFC");
          const itemPath = entry.prefix ? `${entry.prefix}/${normName}` : normName;
          const lower = itemPath.toLowerCase();

          if (item.mimeType === FOLDER_MIME) {
            const existingFile = seenLower.get(lower);
            if (existingFile) {
              caseCollisions.add(lower);
              collisionWarnings.push(
                `Remote folder "${itemPath}" collides with file "${existingFile}". Skipping both to prevent data loss.`
              );
              files.delete(existingFile);
              continue;
            }
            folderPathsLower.set(lower, itemPath);
            this.folderPromiseCache.set(`${entry.id}/${normName}`, Promise.resolve(item.id));
            if (!itemPath.startsWith(".")) {
              folders.set(itemPath, item.id);
            }
            nextQueue.push({ id: item.id, prefix: itemPath });
          } else {
            // Google Docs/Sheets/Slides/Shortcuts have no downloadable binary content (alt=media -> 403 fileNotDownloadable)
            if (item.mimeType.startsWith("application/vnd.google-apps.")) {
              collisionWarnings.push(
                `Skipped Google Workspace virtual file "${itemPath}" (${item.mimeType}).`
              );
              continue;
            }

            if (folderPathsLower.has(lower)) {
              caseCollisions.add(lower);
              collisionWarnings.push(
                `Remote file "${itemPath}" collides with folder "${folderPathsLower.get(lower)}". Skipping to prevent data loss.`
              );
              continue;
            }

            const existingCasePath = seenLower.get(lower);
            if (existingCasePath && existingCasePath !== itemPath) {
              caseCollisions.add(lower);
              collisionWarnings.push(
                `Remote case collision between "${existingCasePath}" and "${itemPath}". Skipping both to prevent data loss on case-insensitive OSes.`
              );
              files.delete(existingCasePath);
              continue;
            }
            if (caseCollisions.has(lower)) {
              continue;
            }
            seenLower.set(lower, itemPath);

            const mtime = parseRemoteMtime(item.modifiedTime);
            const existing = files.get(itemPath);
            if (!existing) {
              files.set(itemPath, {
                id: item.id,
                mtime,
                size: Number(item.size ?? 0),
                duplicateIds: [],
              });
            } else if (mtime >= existing.mtime) {
              // Track shadowed duplicate sibling ID so concurrent creations are reconciled without silent loss
              files.set(itemPath, {
                id: item.id,
                mtime,
                size: Number(item.size ?? 0),
                duplicateIds: [...existing.duplicateIds, existing.id],
              });
            } else {
              existing.duplicateIds.push(item.id);
            }
          }
        }
      });
      queue = nextQueue;
    }

    // Re-check any folders created after a same-named file in concurrent BFS batch
    for (const [fPath] of [...files.entries()]) {
      const lower = fPath.toLowerCase();
      if (folderPathsLower.has(lower)) {
        caseCollisions.add(lower);
        collisionWarnings.push(
          `Remote file "${fPath}" collides with folder "${folderPathsLower.get(lower)}". Skipping to prevent data loss.`
        );
        files.delete(fPath);
      }
    }

    return { files, folders, caseCollisions, collisionWarnings };
  }

  private async renameRemoteFileMetadata(
    fileId: string,
    newFileName: string,
    addParentId?: string,
    removeParentId?: string
  ): Promise<number> {
    const params = new URLSearchParams({ fields: "id,modifiedTime" });
    if (addParentId && removeParentId && addParentId !== removeParentId) {
      params.set("addParents", addParentId);
      params.set("removeParents", removeParentId);
    }
    const updated = await this.apiJson<DriveFileItem>(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
      "PATCH",
      JSON.stringify({ name: newFileName })
    );
    return updated.modifiedTime ? parseRemoteMtime(updated.modifiedTime) || Date.now() : Date.now();
  }

  private async renameRemoteFolder(folderId: string, newFolderName: string): Promise<void> {
    await this.apiJson<DriveFileItem>(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(folderId)}?fields=id`,
      "PATCH",
      JSON.stringify({ name: newFolderName })
    );
  }

  private async uploadFile(
    vaultRootId: string,
    canonicalPath: string,
    content: ArrayBuffer,
    existingFileId?: string,
    renameToFileName?: string
  ): Promise<{ id: string; mtime: number }> {
    this.validateE2eeSettings();

    let payload = content;
    if (this.settings.encryptionEnabled) {
      payload = await encryptBuffer(content, this.settings.encryptionPassword, canonicalPath);
    }

    if (existingFileId) {
      if (renameToFileName) {
        const metaJson = JSON.stringify({
          name: renameToFileName,
        });
        const boundary = `omnisync_mp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const mpBody = buildMultipartRelatedBody(metaJson, payload, boundary);
        const mpRes = await this.requestWithRetry((token) => ({
          url: `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,modifiedTime`,
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": `multipart/related; boundary=${boundary}`,
          },
          body: mpBody,
        }));
        if (mpRes.status === 404) {
          return this.uploadFile(vaultRootId, canonicalPath, content, undefined);
        }
        if (mpRes.status < 200 || mpRes.status >= 300) {
          throw new Error(
            `Multipart update failed for ${canonicalPath} (${mpRes.status}): ${mpRes.text}`
          );
        }
        const mpData = this.parseValidatedJson<DriveFileItem>(mpRes, `PATCH ${canonicalPath}`);
        return {
          id: mpData.id,
          mtime: mpData.modifiedTime ? parseRemoteMtime(mpData.modifiedTime) || Date.now() : Date.now(),
        };
      }

      const res = await this.requestWithRetry((token) => ({
        url: `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=media&fields=id,modifiedTime`,
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: payload,
      }));

      if (res.status === 404) {
        return this.uploadFile(vaultRootId, canonicalPath, content, undefined);
      }

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Upload update failed for ${canonicalPath} (${res.status}): ${res.text}`);
      }
      const data = this.parseValidatedJson<DriveFileItem>(res, `PATCH ${canonicalPath}`);
      return {
        id: data.id,
        mtime: data.modifiedTime ? parseRemoteMtime(data.modifiedTime) || Date.now() : Date.now(),
      };
    }

    // Single-request atomic multipart/related upload so 0-byte ghost files can never exist on Wi-Fi drop!
    const { parentId, fileName } = await this.ensureParentFolders(vaultRootId, canonicalPath);
    const metadataJson = JSON.stringify({
      name: fileName,
      parents: [parentId],
    });
    const boundary = `omnisync_mp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const multipartBody = buildMultipartRelatedBody(metadataJson, payload, boundary);

    const res = await this.requestWithRetry((token) => ({
      url: `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,modifiedTime`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody,
    }));

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Multipart create failed for ${canonicalPath} (${res.status}): ${res.text}`);
    }
    const created = this.parseValidatedJson<DriveFileItem>(res, `POST ${canonicalPath}`);
    return {
      id: created.id,
      mtime: created.modifiedTime ? parseRemoteMtime(created.modifiedTime) || Date.now() : Date.now(),
    };
  }

  private async downloadFile(fileId: string, expectedCanonicalPath?: string): Promise<ArrayBuffer> {
    const res = await this.requestWithRetry((token) => ({
      url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    }));

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Download failed (${res.status}): ${res.text}`);
    }

    const raw = res.arrayBuffer;
    const encrypted = isEncryptedBuffer(raw);

    if (encrypted) {
      if (!this.settings.encryptionEnabled || !this.settings.encryptionPassword.trim()) {
        throw new Error(
          "Remote file is E2EE-encrypted, but E2EE is disabled or password is empty locally. Refusing to overwrite local file."
        );
      }
      return decryptBuffer(raw, this.settings.encryptionPassword, expectedCanonicalPath);
    }

    if (this.settings.encryptionEnabled) {
      throw new Error(
        "Remote file is NOT E2EE-encrypted, while E2EE is enabled locally. Refusing unencrypted downgrade overwrite."
      );
    }

    return raw;
  }

  /**
   * Moves a remote file or folder into Google Drive's 30-day Trash bin (`trashed: true`)
   * instead of permanently destroying it via HTTP DELETE.
   */
  private async trashRemoteItem(fileId: string): Promise<void> {
    const res = await this.requestWithRetry((token) => ({
      url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id`,
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    }));
    if (res.status === 404) return;
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Google Drive trash error (${res.status}): ${res.text}`);
    }
  }

  private async writeLocalFile(
    adapter: DataAdapter,
    localRelPath: string,
    buf: ArrayBuffer
  ): Promise<void> {
    if (this.vaultOps?.writeFile) {
      await this.vaultOps.writeFile(localRelPath, buf);
    } else {
      await adapter.writeBinary(localRelPath, buf);
    }
  }

  private async safeTrashLocal(adapter: DataAdapter, localRelPath: string, isFolder = false): Promise<void> {
    if (this.vaultOps?.trashFile) {
      await this.vaultOps.trashFile(localRelPath);
    } else if (typeof adapter.trashLocal === "function") {
      await adapter.trashLocal(localRelPath);
    } else if (isFolder && typeof adapter.rmdir === "function") {
      await adapter.rmdir(localRelPath, false);
    } else {
      await adapter.remove(localRelPath);
    }
  }

  private ensureSingleLocalDir(adapter: DataAdapter, dirPath: string): Promise<void> {
    const key = dirPath.toLowerCase();
    const pending = this.localDirPromiseCache.get(key);
    if (pending) return pending;

    const p = (async () => {
      if (await adapter.exists(dirPath)) return;
      try {
        await adapter.mkdir(dirPath);
      } catch (err) {
        // Ignore EEXIST race when another worker created the directory milliseconds earlier
        if (!(await adapter.exists(dirPath))) {
          throw err;
        }
      }
    })();

    const guarded = p.catch((err) => {
      this.localDirPromiseCache.delete(key);
      throw err;
    });
    this.localDirPromiseCache.set(key, guarded);
    return guarded;
  }

  private async ensureLocalParentDirs(
    adapter: DataAdapter,
    localRelPath: string,
    allocateConflictFn?: (canonicalOrLocal: string) => Promise<string>
  ): Promise<void> {
    const parts = localRelPath.split("/").filter(Boolean);
    parts.pop();
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const stat = await adapter.stat(current);
      if (stat && stat.type === "file") {
        const backupPath = allocateConflictFn
          ? await allocateConflictFn(current)
          : buildConflictPath(current);
        const existingBuf = await adapter.readBinary(current);
        await adapter.remove(current);
        await this.writeLocalFile(adapter, backupPath, existingBuf);
        await this.ensureSingleLocalDir(adapter, current);
      } else if (!stat) {
        await this.ensureSingleLocalDir(adapter, current);
      }
    }
  }

  async testConnection(): Promise<boolean> {
    await this.getVaultRootFolderId();
    return true;
  }

  private sortPathsForSafeSync(paths: string[]): string[] {
    const priority = (p: string): number => {
      if (
        p.startsWith(`${CANONICAL_CONFIG_DIR}/`) &&
        !p.slice(CANONICAL_CONFIG_DIR.length + 1).includes("/") &&
        p.endsWith(".json")
      ) {
        return 0;
      }
      if (p.startsWith(`${CANONICAL_CONFIG_DIR}/plugins/`) && p.endsWith("/manifest.json")) {
        return 1;
      }
      if (p.startsWith(`${CANONICAL_CONFIG_DIR}/plugins/`)) return 2;
      if (p.startsWith(`${CANONICAL_CONFIG_DIR}/themes/`)) return 3;
      if (p.startsWith(`${CANONICAL_CONFIG_DIR}/snippets/`)) return 4;
      if (p.startsWith(`${CANONICAL_CONFIG_DIR}/`)) return 5;
      return 6;
    };
    return paths.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
  }

  async syncVault(
    adapter: DataAdapter,
    configDir: string
  ): Promise<SyncSummary> {
    this.validateE2eeSettings();
    const currentEncKeyId = await computeEncryptionKeyId(
      this.settings.encryptionEnabled,
      this.settings.encryptionPassword
    );

    const summary: SyncSummary = {
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      skippedLargeFiles: 0,
      configUpdated: false,
      errors: [],
    };

    const vaultRootId = await this.getVaultRootFolderId();

    const currentScopeKey = buildSyncScopeKey(this.settings, this.vaultName);
    const scopeMatches =
      (!this.syncIndexData.scopeKey || this.syncIndexData.scopeKey === currentScopeKey) &&
      (!this.syncIndexData.rootFolderId || this.syncIndexData.rootFolderId === vaultRootId);
    const rawPrevIndex: Record<string, SyncFileRecord> = scopeMatches
      ? { ...this.syncIndexData.files }
      : {};
    const prevFolders: Record<string, string> = scopeMatches
      ? { ...this.syncIndexData.folders }
      : {};

    // Prune any previously tracked paths whose category toggle (e.g., syncPlugins) is now disabled (R2-BUG-07)
    const prevIndex: Record<string, SyncFileRecord> = {};
    for (const [k, rec] of Object.entries(rawPrevIndex)) {
      if (shouldSyncPath(k, configDir, this.settings, this.ownPluginFolder)) {
        prevIndex[k] = rec;
      }
    }

    const wasBootstrapped =
      scopeMatches &&
      (this.syncIndexData.bootstrapped === true ||
        (this.syncIndexData.bootstrapped === undefined && Object.keys(prevIndex).length > 0));
    const isFreshBootstrap = !wasBootstrapped;
    const nextIndex: Record<string, SyncFileRecord> = { ...prevIndex };
    const nextFolders: Record<string, string> = { ...prevFolders };

    const [localScan, remoteScan] = await Promise.all([
      scanLocalVault(adapter, configDir, this.settings, this.ownPluginFolder),
      this.listAllRemoteItems(vaultRootId),
    ]);

    summary.errors.push(...localScan.collisions, ...remoteScan.collisionWarnings);

    const localFiles = localScan.files;
    const remoteFiles = remoteScan.files;

    // Only genuine simultaneous 2-file remote case collisions are blocked (local collisions were already filtered in scanLocalVault)
    const blockedLower = new Set<string>(remoteScan.caseCollisions);

    const allocatedConflicts = new Set<string>();
    const allocateUniqueConflictCanonical = async (baseCanonical: string): Promise<string> => {
      const now = Date.now();
      for (let counter = 0; counter < 1000; counter++) {
        const candidate = buildConflictPath(baseCanonical, now, counter);
        const localCandidate = toLocalPath(candidate, configDir);
        if (
          !allocatedConflicts.has(candidate.toLowerCase()) &&
          !remoteFiles.has(candidate) &&
          !nextIndex[candidate] &&
          !(await adapter.exists(localCandidate))
        ) {
          allocatedConflicts.add(candidate.toLowerCase());
          return candidate;
        }
      }
      return buildConflictPath(baseCanonical, now, Math.floor(Math.random() * 100_000));
    };

    const readVerifiedLocal = async (
      localPath: string
    ): Promise<{ buf: ArrayBuffer; mtime: number; size: number; sha256: string }> => {
      const statBefore = await adapter.stat(localPath);
      const buf = await adapter.readBinary(localPath);
      const sha256 = await sha256Hex(buf);
      return {
        buf,
        mtime: statBefore?.mtime ?? Date.now(),
        size: buf.byteLength,
        sha256,
      };
    };

    const writeLocalAndRecord = async (
      canonicalPath: string,
      remoteId: string,
      remoteMtime: number,
      buf: ArrayBuffer,
      precomputedSha?: string
    ): Promise<void> => {
      const targetLocalPath = toLocalPath(canonicalPath, configDir);
      await this.ensureLocalParentDirs(adapter, targetLocalPath, async (p) =>
        toLocalPath(await allocateUniqueConflictCanonical(p), configDir)
      );
      await this.writeLocalFile(adapter, targetLocalPath, buf);
      const stat = await adapter.stat(targetLocalPath);
      const sha256 = precomputedSha ?? (await sha256Hex(buf));
      nextIndex[canonicalPath] = {
        path: canonicalPath,
        remoteId,
        localMtime: stat?.mtime ?? Date.now(),
        remoteMtime,
        size: buf.byteLength,
        sha256,
        encKeyId: currentEncKeyId,
      };
      if (canonicalPath.startsWith(`${CANONICAL_CONFIG_DIR}/`)) {
        summary.configUpdated = true;
      }
    };

    const saveConflictAndMaybeUpload = async (
      baseCanonical: string,
      conflictContent: ArrayBuffer,
      conflictSha: string
    ): Promise<void> => {
      const conflictCanonical = await allocateUniqueConflictCanonical(baseCanonical);
      const conflictLocal = toLocalPath(conflictCanonical, configDir);
      await this.ensureLocalParentDirs(adapter, conflictLocal);
      await this.writeLocalFile(adapter, conflictLocal, conflictContent);

      if (shouldSyncPath(conflictCanonical, configDir, this.settings, this.ownPluginFolder)) {
        const conflictStat = await adapter.stat(conflictLocal);
        const conflictUp = await this.uploadFile(vaultRootId, conflictCanonical, conflictContent);
        nextIndex[conflictCanonical] = {
          path: conflictCanonical,
          remoteId: conflictUp.id,
          localMtime: conflictStat?.mtime ?? Date.now(),
          remoteMtime: conflictUp.mtime,
          size: conflictContent.byteLength,
          sha256: conflictSha,
          encKeyId: currentEncKeyId,
        };
      }
    };

    const reconcileRemoteDuplicates = async (
      canonicalPath: string,
      duplicateIds: string[],
      knownShas: Set<string>
    ): Promise<void> => {
      for (const dupId of duplicateIds) {
        try {
          const dupBuf = await this.downloadFile(dupId, canonicalPath);
          const dupSha = await sha256Hex(dupBuf);
          if (!knownShas.has(dupSha)) {
            knownShas.add(dupSha);
            summary.conflicts++;
            await saveConflictAndMaybeUpload(canonicalPath, dupBuf, dupSha);
          }
          await this.trashRemoteItem(dupId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push(`${canonicalPath} (duplicate ${dupId}): ${msg}`);
        }
      }
    };

    const skippedFoldersLower = new Set<string>();
    const markSkippedAncestors = (canonicalPath: string) => {
      const parts = canonicalPath.split("/");
      parts.pop();
      let cur = "";
      for (const seg of parts) {
        cur = cur ? `${cur}/${seg}` : seg;
        skippedFoldersLower.add(cur.toLowerCase());
      }
    };

    let opsSinceCheckpoint = 0;
    let checkpointChain = Promise.resolve();
    let bootstrapCompleted = wasBootstrapped;
    const maybeCheckpoint = async (force = false): Promise<void> => {
      if (!force && opsSinceCheckpoint < 10) return;
      opsSinceCheckpoint = 0;
      const snapshot: SyncIndexData = {
        scopeKey: currentScopeKey,
        rootFolderId: vaultRootId,
        bootstrapped: bootstrapCompleted,
        files: { ...nextIndex },
        folders: { ...nextFolders },
      };
      // Recover from any transient earlier checkpoint failure so later saves and finally never get poisoned
      const runSave = async () => {
        try {
          await this.saveSyncIndex(snapshot);
        } catch (err) {
          if (!force) throw err;
          await sleep(100);
          await this.saveSyncIndex(snapshot);
        }
      };
      const nextSave = checkpointChain
        .catch((err) => {
          console.warn("OmniSync transient checkpoint warning:", err);
        })
        .then(runSave);
      checkpointChain = nextSave;
      await nextSave;
    };

    const maxLocalBytes = Math.max(1, this.settings.maxFileSizeMB || 50) * 1024 * 1024;
    const maxRemoteBytes =
      maxLocalBytes + (this.settings.encryptionEnabled ? E2EE_OVERHEAD_BYTES : 0);

    try {
      // --- Pre-pass: Handle Case-Only Renames Atomically (`todo.md` <-> `Todo.md`, R2-BUG-01) ---
      const handledPaths = new Set<string>();
      const localByLower = new Map<string, string>();
      for (const k of localFiles.keys()) localByLower.set(k.toLowerCase(), k);
      const remoteByLower = new Map<string, string>();
      for (const k of remoteFiles.keys()) remoteByLower.set(k.toLowerCase(), k);

      const syncRemoteFolderCasing = async (oldFilePath: string, newFilePath: string) => {
        const oldParts = oldFilePath.split("/");
        const newParts = newFilePath.split("/");
        oldParts.pop();
        newParts.pop();
        let oldPrefix = "";
        let newPrefix = "";
        for (let i = 0; i < oldParts.length && i < newParts.length; i++) {
          oldPrefix = oldPrefix ? `${oldPrefix}/${oldParts[i]}` : oldParts[i];
          newPrefix = newPrefix ? `${newPrefix}/${newParts[i]}` : newParts[i];
          if (oldParts[i] !== newParts[i]) {
            const folderId = remoteScan.folders.get(oldPrefix);
            if (folderId && !remoteScan.folders.has(newPrefix)) {
              await this.renameRemoteFolder(folderId, newParts[i]);
              // Update remoteScan.folders and nextFolders keys under oldPrefix -> newPrefix
              for (const [k, fid] of [...remoteScan.folders.entries()]) {
                if (k === oldPrefix || k.startsWith(`${oldPrefix}/`)) {
                  const updatedKey = newPrefix + k.slice(oldPrefix.length);
                  remoteScan.folders.delete(k);
                  remoteScan.folders.set(updatedKey, fid);
                }
              }
              for (const [k, fid] of [...Object.entries(nextFolders)]) {
                if (k === oldPrefix || k.startsWith(`${oldPrefix}/`)) {
                  const updatedKey = newPrefix + k.slice(oldPrefix.length);
                  delete nextFolders[k];
                  nextFolders[updatedKey] = fid;
                }
              }
              this.folderPromiseCache.clear();
            }
          }
        }
      };

      for (const [oldPath, prev] of Object.entries(prevIndex)) {
        const lower = oldPath.toLowerCase();
        if (blockedLower.has(lower)) continue;

        const curLocalKey = localByLower.get(lower);
        const curRemoteKey = remoteByLower.get(lower);

        // 1) Local case-only rename: `oldPath` -> `curLocalKey` while remote still has `oldPath`
        if (
          curLocalKey &&
          curLocalKey !== oldPath &&
          !prevIndex[curLocalKey] &&
          curRemoteKey === oldPath
        ) {
          try {
            const localEntry = localFiles.get(curLocalKey)!;
            const remoteEntry = remoteFiles.get(oldPath)!;
            if (localEntry.size > maxLocalBytes || remoteEntry.size > maxRemoteBytes) {
              summary.skippedLargeFiles++;
              markSkippedAncestors(curLocalKey);
              handledPaths.add(oldPath);
              handledPaths.add(curLocalKey);
              continue;
            }
            const verifiedLocal = await readVerifiedLocal(localEntry.localPath);
            const remoteChanged =
              remoteEntry.id !== prev.remoteId || remoteEntry.mtime !== prev.remoteMtime;
            const oldFileName = oldPath.split("/").pop()!;
            const newFileName = curLocalKey.split("/").pop()!;
            const oldDir = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : "";
            const newDir = curLocalKey.includes("/") ? curLocalKey.slice(0, curLocalKey.lastIndexOf("/")) : "";
            if (oldDir !== newDir) {
              await syncRemoteFolderCasing(oldPath, curLocalKey);
            }

            if (!remoteChanged) {
              const contentOrKeyChanged =
                verifiedLocal.sha256 !== prev.sha256 ||
                (prev.encKeyId ?? "plain") !== currentEncKeyId;
              let newRemoteMtime: number;
              if (contentOrKeyChanged) {
                const up = await this.uploadFile(
                  vaultRootId,
                  curLocalKey,
                  verifiedLocal.buf,
                  remoteEntry.id,
                  newFileName !== oldFileName ? newFileName : undefined
                );
                newRemoteMtime = up.mtime;
              } else if (newFileName !== oldFileName) {
                newRemoteMtime = await this.renameRemoteFileMetadata(
                  remoteEntry.id,
                  newFileName
                );
              } else {
                newRemoteMtime = remoteEntry.mtime;
              }
              delete nextIndex[oldPath];
              nextIndex[curLocalKey] = {
                path: curLocalKey,
                remoteId: remoteEntry.id,
                localMtime: verifiedLocal.mtime,
                remoteMtime: newRemoteMtime,
                size: verifiedLocal.size,
                sha256: verifiedLocal.sha256,
                encKeyId: currentEncKeyId,
              };
              summary.uploaded++;
            } else {
              const remoteBuf = await this.downloadFile(remoteEntry.id, oldPath);
              const remoteSha = await sha256Hex(remoteBuf);
              if (remoteSha !== verifiedLocal.sha256) {
                summary.conflicts++;
                await saveConflictAndMaybeUpload(curLocalKey, remoteBuf, remoteSha);
              }
              const up = await this.uploadFile(
                vaultRootId,
                curLocalKey,
                verifiedLocal.buf,
                remoteEntry.id,
                newFileName !== oldFileName ? newFileName : undefined
              );
              delete nextIndex[oldPath];
              nextIndex[curLocalKey] = {
                path: curLocalKey,
                remoteId: up.id,
                localMtime: verifiedLocal.mtime,
                remoteMtime: up.mtime,
                size: verifiedLocal.size,
                sha256: verifiedLocal.sha256,
                encKeyId: currentEncKeyId,
              };
              summary.uploaded++;
            }
            handledPaths.add(oldPath);
            handledPaths.add(curLocalKey);
            opsSinceCheckpoint++;
            await maybeCheckpoint();
          } catch (err) {
            summary.errors.push(
              `${curLocalKey}: ${err instanceof Error ? err.message : String(err)}`
            );
            handledPaths.add(oldPath);
            handledPaths.add(curLocalKey);
          }
          continue;
        }

        // 2) Remote case-only rename: `oldPath` -> `curRemoteKey` while local still has `oldPath`
        if (
          curRemoteKey &&
          curRemoteKey !== oldPath &&
          !prevIndex[curRemoteKey] &&
          curLocalKey === oldPath
        ) {
          try {
            const localEntry = localFiles.get(oldPath)!;
            const remoteEntry = remoteFiles.get(curRemoteKey)!;
            if (localEntry.size > maxLocalBytes || remoteEntry.size > maxRemoteBytes) {
              summary.skippedLargeFiles++;
              markSkippedAncestors(curRemoteKey);
              handledPaths.add(oldPath);
              handledPaths.add(curRemoteKey);
              continue;
            }
            const verifiedLocal = await readVerifiedLocal(localEntry.localPath);
            const remoteBuf = await this.downloadFile(remoteEntry.id, curRemoteKey);
            const remoteSha = await sha256Hex(remoteBuf);

            if (
              verifiedLocal.sha256 !== prev.sha256 &&
              verifiedLocal.sha256 !== remoteSha
            ) {
              summary.conflicts++;
              await saveConflictAndMaybeUpload(
                curRemoteKey,
                verifiedLocal.buf,
                verifiedLocal.sha256
              );
            }

            // Remove old casing BEFORE writing new casing so case-insensitive OSes update cleanly
            await this.safeTrashLocal(adapter, localEntry.localPath);
            delete nextIndex[oldPath];
            await writeLocalAndRecord(
              curRemoteKey,
              remoteEntry.id,
              remoteEntry.mtime,
              remoteBuf,
              remoteSha
            );
            summary.downloaded++;
            handledPaths.add(oldPath);
            handledPaths.add(curRemoteKey);
            opsSinceCheckpoint++;
            await maybeCheckpoint();
          } catch (err) {
            summary.errors.push(
              `${curRemoteKey}: ${err instanceof Error ? err.message : String(err)}`
            );
            handledPaths.add(oldPath);
            handledPaths.add(curRemoteKey);
          }
        }
      }

      const rawAllPaths = new Set<string>([
        ...localFiles.keys(),
        ...remoteFiles.keys(),
        ...Object.keys(prevIndex),
      ]);
      const orderedPaths = this.sortPathsForSafeSync(
        [...rawAllPaths].filter((p) => !handledPaths.has(p))
      );

      // Exact SHA-256 pre-verification for planned deletions & configurable limit (R2-BUG-08)
      const verifiedLocalDeletes = new Map<
        string,
        { unchanged: boolean; verified: { buf: ArrayBuffer; mtime: number; size: number; sha256: string } }
      >();
      let plannedLocalDeletes = 0;
      let plannedRemoteDeletes = 0;

      for (const canonicalPath of orderedPaths) {
        if (!shouldSyncPath(canonicalPath, configDir, this.settings, this.ownPluginFolder)) {
          continue;
        }
        if (blockedLower.has(canonicalPath.toLowerCase())) continue;
        const local = localFiles.get(canonicalPath);
        const remote = remoteFiles.get(canonicalPath);
        const prev = prevIndex[canonicalPath];

        if (local && !remote && prev && local.size <= maxLocalBytes) {
          const verified = await readVerifiedLocal(local.localPath);
          const unchanged = prev.sha256
            ? verified.sha256 === prev.sha256
            : local.size === prev.size && Math.abs(local.mtime - prev.localMtime) < 1000;
          verifiedLocalDeletes.set(canonicalPath, { unchanged, verified });
          if (unchanged) plannedLocalDeletes++;
        } else if (
          !local &&
          remote &&
          prev &&
          remote.size <= maxRemoteBytes &&
          remote.id === prev.remoteId &&
          remote.mtime === prev.remoteMtime
        ) {
          plannedRemoteDeletes++;
        }
      }

      const maxDel = Math.max(0, Math.round(this.settings.maxDeletionsPerSync ?? 50));
      const allowLocalDeletes = maxDel === 0 || plannedLocalDeletes <= maxDel;
      const allowRemoteDeletes = maxDel === 0 || plannedRemoteDeletes <= maxDel;
      if (!allowLocalDeletes) {
        summary.errors.push(
          `Safety guard: blocked ${plannedLocalDeletes} local deletions in a single sync (limit ${maxDel}; raise "Maximum deletions per sync" in settings if intentional).`
        );
      }
      if (!allowRemoteDeletes) {
        summary.errors.push(
          `Safety guard: blocked ${plannedRemoteDeletes} remote deletions in a single sync (limit ${maxDel}; raise "Maximum deletions per sync" in settings if intentional).`
        );
      }

      // Group paths by lowercase key so case-variants never execute concurrently on case-insensitive disks
      const lowerBuckets = new Map<string, string[]>();
      for (const p of orderedPaths) {
        const l = p.toLowerCase();
        const bucket = lowerBuckets.get(l);
        if (bucket) bucket.push(p);
        else lowerBuckets.set(l, [p]);
      }

      await runWithConcurrency([...lowerBuckets.values()], 3, async (bucket) => {
        // Handle cross-OS case mismatch on initial join / independent creation (e.g. local `Todo.md` vs remote `todo.md`)
        const bucketLocalOnly = bucket.filter(
          (p) => localFiles.has(p) && !remoteFiles.has(p) && !prevIndex[p]
        );
        const bucketRemoteOnly = bucket.filter(
          (p) => remoteFiles.has(p) && !localFiles.has(p) && !prevIndex[p]
        );
        if (
          bucket.length === 2 &&
          bucketLocalOnly.length === 1 &&
          bucketRemoteOnly.length === 1 &&
          !blockedLower.has(bucket[0].toLowerCase())
        ) {
          const localCanon = bucketLocalOnly[0];
          const remoteCanon = bucketRemoteOnly[0];
          if (
            shouldSyncPath(localCanon, configDir, this.settings, this.ownPluginFolder) &&
            shouldSyncPath(remoteCanon, configDir, this.settings, this.ownPluginFolder)
          ) {
            const pErr =
              validatePortablePath(localCanon) ?? validatePortablePath(remoteCanon);
            if (pErr) {
              summary.errors.push(`Skipped non-portable path "${localCanon}": ${pErr}`);
              markSkippedAncestors(localCanon);
              return;
            }
            const localEntry = localFiles.get(localCanon)!;
            const remoteEntry = remoteFiles.get(remoteCanon)!;
            if (localEntry.size > maxLocalBytes || remoteEntry.size > maxRemoteBytes) {
              summary.skippedLargeFiles++;
              markSkippedAncestors(localCanon);
              return;
            }
            try {
              const verifiedLocal = await readVerifiedLocal(localEntry.localPath);
              const remoteBuf = await this.downloadFile(remoteEntry.id, remoteCanon);
              const remoteSha = await sha256Hex(remoteBuf);

              if (verifiedLocal.sha256 === remoteSha) {
                await this.safeTrashLocal(adapter, localEntry.localPath);
                await writeLocalAndRecord(
                  remoteCanon,
                  remoteEntry.id,
                  remoteEntry.mtime,
                  remoteBuf,
                  remoteSha
                );
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                return;
              }

              if (
                isFreshBootstrap &&
                remoteCanon.startsWith(`${CANONICAL_CONFIG_DIR}/`)
              ) {
                const backupCanonical = await allocateUniqueConflictCanonical(remoteCanon);
                const backupLocal = toLocalPath(backupCanonical, configDir);
                await this.ensureLocalParentDirs(adapter, backupLocal);
                await this.writeLocalFile(adapter, backupLocal, verifiedLocal.buf);

                await this.safeTrashLocal(adapter, localEntry.localPath);
                await writeLocalAndRecord(
                  remoteCanon,
                  remoteEntry.id,
                  remoteEntry.mtime,
                  remoteBuf,
                  remoteSha
                );
                summary.downloaded++;
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                return;
              }

              summary.conflicts++;
              const localLeaf = localCanon.split("/").pop()!;
              if (this.settings.conflictStrategy === "keep-both") {
                await saveConflictAndMaybeUpload(localCanon, remoteBuf, remoteSha);
                const up = await this.uploadFile(
                  vaultRootId,
                  localCanon,
                  verifiedLocal.buf,
                  remoteEntry.id,
                  localLeaf
                );
                nextIndex[localCanon] = {
                  path: localCanon,
                  remoteId: up.id,
                  localMtime: verifiedLocal.mtime,
                  remoteMtime: up.mtime,
                  size: verifiedLocal.size,
                  sha256: verifiedLocal.sha256,
                  encKeyId: currentEncKeyId,
                };
                summary.uploaded++;
              } else if (verifiedLocal.mtime >= remoteEntry.mtime) {
                const up = await this.uploadFile(
                  vaultRootId,
                  localCanon,
                  verifiedLocal.buf,
                  remoteEntry.id,
                  localLeaf
                );
                nextIndex[localCanon] = {
                  path: localCanon,
                  remoteId: up.id,
                  localMtime: verifiedLocal.mtime,
                  remoteMtime: up.mtime,
                  size: verifiedLocal.size,
                  sha256: verifiedLocal.sha256,
                  encKeyId: currentEncKeyId,
                };
                summary.uploaded++;
              } else {
                await this.safeTrashLocal(adapter, localEntry.localPath);
                await writeLocalAndRecord(
                  remoteCanon,
                  remoteEntry.id,
                  remoteEntry.mtime,
                  remoteBuf,
                  remoteSha
                );
                summary.downloaded++;
              }
              opsSinceCheckpoint++;
              await maybeCheckpoint();
            } catch (err) {
              summary.errors.push(
                `${localCanon}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
            return;
          }
        }

        for (const canonicalPath of bucket) {
          if (!shouldSyncPath(canonicalPath, configDir, this.settings, this.ownPluginFolder)) {
            continue;
          }
          if (blockedLower.has(canonicalPath.toLowerCase())) {
            markSkippedAncestors(canonicalPath);
            continue;
          }

          const portabilityErr = validatePortablePath(canonicalPath);
          if (portabilityErr) {
            summary.errors.push(`Skipped non-portable path "${canonicalPath}": ${portabilityErr}`);
            markSkippedAncestors(canonicalPath);
            continue;
          }

          const local = localFiles.get(canonicalPath);
          const remote = remoteFiles.get(canonicalPath);
          const prev = prevIndex[canonicalPath];
          const targetLocalPath = local?.localPath ?? toLocalPath(canonicalPath, configDir);

          try {
            if ((local && local.size > maxLocalBytes) || (remote && remote.size > maxRemoteBytes)) {
              summary.skippedLargeFiles++;
              markSkippedAncestors(canonicalPath);
              continue;
            }

            // Case 1: Only exists locally
            if (local && !remote) {
              if (prev) {
                const precheck =
                  verifiedLocalDeletes.get(canonicalPath) ?? {
                    unchanged: false,
                    verified: await readVerifiedLocal(targetLocalPath),
                  };

                if (precheck.unchanged) {
                  if (!allowLocalDeletes) continue;
                  await this.safeTrashLocal(adapter, targetLocalPath);
                  delete nextIndex[canonicalPath];
                  summary.deletedLocal++;
                  opsSinceCheckpoint++;
                  await maybeCheckpoint();
                  continue;
                }

                const up = await this.uploadFile(
                  vaultRootId,
                  canonicalPath,
                  precheck.verified.buf
                );
                nextIndex[canonicalPath] = {
                  path: canonicalPath,
                  remoteId: up.id,
                  localMtime: precheck.verified.mtime,
                  remoteMtime: up.mtime,
                  size: precheck.verified.size,
                  sha256: precheck.verified.sha256,
                  encKeyId: currentEncKeyId,
                };
                summary.uploaded++;
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                continue;
              }

              const verified = await readVerifiedLocal(targetLocalPath);
              const up = await this.uploadFile(vaultRootId, canonicalPath, verified.buf);
              nextIndex[canonicalPath] = {
                path: canonicalPath,
                remoteId: up.id,
                localMtime: verified.mtime,
                remoteMtime: up.mtime,
                size: verified.size,
                sha256: verified.sha256,
                encKeyId: currentEncKeyId,
              };
              summary.uploaded++;
              opsSinceCheckpoint++;
              await maybeCheckpoint();
              continue;
            }

            // Case 2: Only exists remotely
            if (!local && remote) {
              const remoteUnchanged =
                prev &&
                remote.id === prev.remoteId &&
                remote.mtime === prev.remoteMtime &&
                remote.duplicateIds.length === 0;
              if (remoteUnchanged) {
                if (!allowRemoteDeletes) continue;
                await this.trashRemoteItem(remote.id);
                delete nextIndex[canonicalPath];
                summary.deletedRemote++;
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                continue;
              }

              const buf = await this.downloadFile(remote.id, canonicalPath);
              const remoteSha = await sha256Hex(buf);
              await writeLocalAndRecord(canonicalPath, remote.id, remote.mtime, buf, remoteSha);
              summary.downloaded++;

              if (remote.duplicateIds.length > 0) {
                await reconcileRemoteDuplicates(
                  canonicalPath,
                  remote.duplicateIds,
                  new Set([remoteSha])
                );
              }
              opsSinceCheckpoint++;
              await maybeCheckpoint();
              continue;
            }

            // Case 3: Deleted on both sides
            if (!local && !remote) {
              if (prev) {
                delete nextIndex[canonicalPath];
                opsSinceCheckpoint++;
              }
              continue;
            }

            // Case 4: Exists on both sides
            if (local && remote) {
              const encKeyChanged =
                Boolean(prev) && (prev.encKeyId ?? "plain") !== currentEncKeyId;
              const hasRemoteDuplicates = remote.duplicateIds.length > 0;

              const SKIP_HASH_THRESHOLD_BYTES = 1024 * 1024; // Only trust mtime+size fast-path for large (>1 MB) attachments
              const metaLocalSame =
                Boolean(prev) &&
                local.size > SKIP_HASH_THRESHOLD_BYTES &&
                local.size === prev.size &&
                local.mtime === prev.localMtime;
              const metaRemoteSame =
                Boolean(prev) &&
                remote.id === prev.remoteId &&
                remote.mtime === prev.remoteMtime;

              if (metaLocalSame && metaRemoteSame && !encKeyChanged && !hasRemoteDuplicates) {
                continue;
              }

              const verifiedLocal = await readVerifiedLocal(targetLocalPath);
              const localChanged = !prev || verifiedLocal.sha256 !== prev.sha256;
              const remoteChanged =
                !prev ||
                remote.id !== prev.remoteId ||
                remote.mtime !== prev.remoteMtime ||
                hasRemoteDuplicates;

              if (!localChanged && !remoteChanged && !encKeyChanged && prev) {
                nextIndex[canonicalPath] = {
                  ...prev,
                  localMtime: verifiedLocal.mtime,
                };
                opsSinceCheckpoint++;
                continue;
              }

              // Local content changed OR E2EE setting/password changed while remote is untouched (R2-BUG-02)
              if ((localChanged || encKeyChanged) && !remoteChanged) {
                const up = await this.uploadFile(
                  vaultRootId,
                  canonicalPath,
                  verifiedLocal.buf,
                  remote.id
                );
                nextIndex[canonicalPath] = {
                  path: canonicalPath,
                  remoteId: up.id,
                  localMtime: verifiedLocal.mtime,
                  remoteMtime: up.mtime,
                  size: verifiedLocal.size,
                  sha256: verifiedLocal.sha256,
                  encKeyId: currentEncKeyId,
                };
                summary.uploaded++;
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                continue;
              }

              if (!localChanged && remoteChanged && !hasRemoteDuplicates) {
                const remoteBuf = await this.downloadFile(remote.id, canonicalPath);
                const remoteSha = await sha256Hex(remoteBuf);
                await writeLocalAndRecord(
                  canonicalPath,
                  remote.id,
                  remote.mtime,
                  remoteBuf,
                  remoteSha
                );
                summary.downloaded++;
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                continue;
              }

              // Both sides changed, !prev on both sides, or concurrent duplicate sibling files exist on Drive (R2-BUG-05)
              const remoteBuf = await this.downloadFile(remote.id, canonicalPath);
              const remoteSha = await sha256Hex(remoteBuf);

              if (hasRemoteDuplicates) {
                await reconcileRemoteDuplicates(
                  canonicalPath,
                  remote.duplicateIds,
                  new Set([verifiedLocal.sha256, remoteSha])
                );
              }

              if (verifiedLocal.sha256 === remoteSha) {
                nextIndex[canonicalPath] = {
                  path: canonicalPath,
                  remoteId: remote.id,
                  localMtime: verifiedLocal.mtime,
                  remoteMtime: remote.mtime,
                  size: verifiedLocal.size,
                  sha256: remoteSha,
                  encKeyId: currentEncKeyId,
                };
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                continue;
              }

              if (
                isFreshBootstrap &&
                !prev &&
                canonicalPath.startsWith(`${CANONICAL_CONFIG_DIR}/`)
              ) {
                const backupCanonical = await allocateUniqueConflictCanonical(canonicalPath);
                const backupLocal = toLocalPath(backupCanonical, configDir);
                await this.ensureLocalParentDirs(adapter, backupLocal);
                await this.writeLocalFile(adapter, backupLocal, verifiedLocal.buf);

                await writeLocalAndRecord(
                  canonicalPath,
                  remote.id,
                  remote.mtime,
                  remoteBuf,
                  remoteSha
                );
                summary.downloaded++;
                opsSinceCheckpoint++;
                await maybeCheckpoint();
                continue;
              }

              summary.conflicts++;
              if (this.settings.conflictStrategy === "keep-both") {
                await saveConflictAndMaybeUpload(canonicalPath, remoteBuf, remoteSha);

                const up = await this.uploadFile(
                  vaultRootId,
                  canonicalPath,
                  verifiedLocal.buf,
                  remote.id
                );
                nextIndex[canonicalPath] = {
                  path: canonicalPath,
                  remoteId: up.id,
                  localMtime: verifiedLocal.mtime,
                  remoteMtime: up.mtime,
                  size: verifiedLocal.size,
                  sha256: verifiedLocal.sha256,
                  encKeyId: currentEncKeyId,
                };
                summary.uploaded++;
              } else if (verifiedLocal.mtime >= remote.mtime) {
                const up = await this.uploadFile(
                  vaultRootId,
                  canonicalPath,
                  verifiedLocal.buf,
                  remote.id
                );
                nextIndex[canonicalPath] = {
                  path: canonicalPath,
                  remoteId: up.id,
                  localMtime: verifiedLocal.mtime,
                  remoteMtime: up.mtime,
                  size: verifiedLocal.size,
                  sha256: verifiedLocal.sha256,
                  encKeyId: currentEncKeyId,
                };
                summary.uploaded++;
              } else {
                await writeLocalAndRecord(
                  canonicalPath,
                  remote.id,
                  remote.mtime,
                  remoteBuf,
                  remoteSha
                );
                summary.downloaded++;
              }
              opsSinceCheckpoint++;
              await maybeCheckpoint();
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            summary.errors.push(`${canonicalPath}: ${msg}`);
          }
        }
      });

      // --- Two-pass empty folder sync (Pass 1: shallowest-first creations; Pass 2: deepest-first deletions, R2-BUG-06) ---
      if (this.settings.syncEmptyFolders) {
        const allFolderPaths = new Set<string>([
          ...localScan.folders,
          ...remoteScan.folders.keys(),
          ...Object.keys(prevFolders),
        ]);
        const shallowFirst = [...allFolderPaths].sort(
          (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)
        );
        const deepFirst = [...shallowFirst].reverse();

        const foldersWithSyncedFilesLower = new Set<string>();
        for (const p of Object.keys(nextIndex)) {
          const parts = p.split("/");
          parts.pop();
          let cur = "";
          for (const seg of parts) {
            cur = cur ? `${cur}/${seg}` : seg;
            foldersWithSyncedFilesLower.add(cur.toLowerCase());
          }
        }

        // Pass 1: Create new folders shallowest-first
        for (const folderPath of shallowFirst) {
          if (!shouldSyncFolder(folderPath, configDir, this.settings)) continue;
          const hasLocal = localScan.folders.has(folderPath);
          const remoteId = remoteScan.folders.get(folderPath);
          const wasSynced = Boolean(prevFolders[folderPath]);

          try {
            if (hasLocal && !remoteId && !wasSynced) {
              let parent = vaultRootId;
              for (const seg of folderPath.split("/")) {
                parent = await this.findOrCreateFolder(seg, parent);
              }
              nextFolders[folderPath] = parent;
            } else if (!hasLocal && remoteId && !wasSynced) {
              const locFolder = toLocalPath(folderPath, configDir);
              await this.ensureLocalParentDirs(adapter, `${locFolder}/.keep`, async (p) =>
                toLocalPath(await allocateUniqueConflictCanonical(p), configDir)
              );
              if (!(await adapter.exists(locFolder))) {
                await adapter.mkdir(locFolder);
              }
              nextFolders[folderPath] = remoteId;
            } else if (hasLocal && remoteId) {
              nextFolders[folderPath] = remoteId;
            }
          } catch (err) {
            summary.errors.push(
              `Folder ${folderPath}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }

        // Pass 2: Remove deleted empty folders deepest-first so children are deleted before parents
        for (const folderPath of deepFirst) {
          if (!shouldSyncFolder(folderPath, configDir, this.settings)) continue;
          const hasLocal = localScan.folders.has(folderPath);
          const remoteId = remoteScan.folders.get(folderPath);
          const wasSynced = Boolean(prevFolders[folderPath]);

          try {
            if (hasLocal && !remoteId && wasSynced) {
              const lowerFolder = folderPath.toLowerCase();
              if (!foldersWithSyncedFilesLower.has(lowerFolder) && !skippedFoldersLower.has(lowerFolder)) {
                const locFolder = toLocalPath(folderPath, configDir);
                if (await adapter.exists(locFolder)) {
                  const listed = await adapter.list(locFolder);
                  if (listed.files.length === 0 && listed.folders.length === 0) {
                    await this.safeTrashLocal(adapter, locFolder, true);
                    delete nextFolders[folderPath];
                  }
                } else {
                  delete nextFolders[folderPath];
                }
              }
            } else if (!hasLocal && remoteId && wasSynced) {
              const lowerFolder = folderPath.toLowerCase();
              if (!foldersWithSyncedFilesLower.has(lowerFolder) && !skippedFoldersLower.has(lowerFolder)) {
                await this.trashRemoteItem(remoteId);
                delete nextFolders[folderPath];
              }
            } else if (!hasLocal && !remoteId) {
              delete nextFolders[folderPath];
            }
          } catch (err) {
            summary.errors.push(
              `Folder ${folderPath}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      }
      // Mark bootstrap completed only if no fatal config/bootstrap errors prevented .obsidian files from syncing
      const hasConfigError = summary.errors.some((e) => e.startsWith(`${CANONICAL_CONFIG_DIR}/`));
      if (!hasConfigError) {
        bootstrapCompleted = true;
      }
    } finally {
      this.syncIndexData.scopeKey = currentScopeKey;
      this.syncIndexData.rootFolderId = vaultRootId;
      this.syncIndexData.bootstrapped = bootstrapCompleted;
      this.syncIndexData.files = nextIndex;
      this.syncIndexData.folders = nextFolders;
      await maybeCheckpoint(true);
    }

    this.settings.lastSyncTime = Date.now();
    await this.saveSettings();
    return summary;
  }
}
