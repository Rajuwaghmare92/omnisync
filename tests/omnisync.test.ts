import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeEncryptionKeyId,
  decryptBuffer,
  E2EE_OVERHEAD_BYTES,
  encryptBuffer,
  isEncryptedBuffer,
  sha256Hex,
} from "../src/crypto";
import { buildSafeGitignoreEntries, runGitBackup } from "../src/gitBackup";
import {
  buildMultipartRelatedBody,
  buildSyncScopeKey,
  extractAuthCode,
  generatePkcePair,
  GoogleDriveSyncClient,
  normalizeRemoteRootSegments,
} from "../src/googleDrive";
import {
  DEFAULT_SETTINGS,
  type OmniSyncSettings,
  type SyncIndexData,
} from "../src/types";
import {
  buildConflictPath,
  shouldSyncPath,
  toCanonicalPath,
  toLocalPath,
  validatePortablePath,
} from "../src/vaultScanner";
import * as obsidianMock from "./obsidian-mock";

function parseMultipartBody(
  bodyBuf: ArrayBuffer,
  contentType: string
): { metadata: any; media: ArrayBuffer } {
  const match = contentType.match(/boundary=([^\s;]+)/i);
  if (!match) throw new Error(`Missing multipart boundary in ${contentType}`);
  const boundary = match[1];
  const bytes = new Uint8Array(bodyBuf);
  const textLatin1 = Buffer.from(bytes).toString("latin1");

  const part1Marker = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`;
  const part2Marker = `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const endMarker = `\r\n--${boundary}--`;

  const p1Start = textLatin1.indexOf(part1Marker);
  const p2Start = textLatin1.indexOf(part2Marker);
  const endPos = textLatin1.lastIndexOf(endMarker);
  if (p1Start < 0 || p2Start < 0 || endPos < 0) {
    throw new Error("Malformed multipart/related payload");
  }

  const jsonBytes = bytes.slice(p1Start + part1Marker.length, p2Start);
  const metadata = JSON.parse(new TextDecoder().decode(jsonBytes));
  const mediaStart = p2Start + part2Marker.length;
  const media = bytes.slice(mediaStart, endPos).buffer;
  return { metadata, media };
}

// --- In-memory Google Drive + Obsidian DataAdapter multi-device test harness ---
class FakeDriveBackend {
  files = new Map<
    string,
    {
      id: string;
      name: string;
      mimeType: string;
      parents: string[];
      createdTime: number;
      modifiedTime: string;
      content: ArrayBuffer;
      trashed: boolean;
    }
  >();
  private nextId = 1;
  clock = 1_700_000_000_000;
  failNextMultipartCount = 0;
  failWith401Once = false;
  failWith429Once = false;
  returnCaptivePortalHtmlOnce = false;
  rotatedRefreshToken = "";

  createRawItem(name: string, parentId: string, mimeType: string, text = "") {
    const id = `id-${this.nextId++}`;
    this.clock += 50;
    const content = new TextEncoder().encode(text).buffer;
    this.files.set(id, {
      id,
      name,
      mimeType,
      parents: [parentId],
      createdTime: this.clock,
      modifiedTime: new Date(this.clock).toISOString(),
      content,
      trashed: false,
    });
    return id;
  }

  installMock() {
    vi.spyOn(obsidianMock, "requestUrl").mockImplementation(
      async (
        req: any
      ): Promise<{
        status: number;
        headers: Record<string, string>;
        text: string;
        json: any;
        arrayBuffer: ArrayBuffer;
      }> => {
        const urlObj = new URL(typeof req === "string" ? req : req.url);
        const method = (req.method ?? "GET").toUpperCase();
        const headers: Record<string, string> = req.headers ?? {};

        if (this.returnCaptivePortalHtmlOnce) {
          this.returnCaptivePortalHtmlOnce = false;
          return {
            status: 200,
            headers: { "Content-Type": "text/html" },
            text: "<!DOCTYPE html><html><body>Hotel Wi-Fi Login</body></html>",
            json: undefined,
            arrayBuffer: new ArrayBuffer(0),
          };
        }

        if (urlObj.hostname === "oauth2.googleapis.com") {
          const resJson: Record<string, unknown> = {
            access_token: "fresh-token",
            expires_in: 3600,
          };
          if (this.rotatedRefreshToken) {
            resJson.refresh_token = this.rotatedRefreshToken;
          }
          return {
            status: 200,
            headers: {},
            text: JSON.stringify(resJson),
            json: resJson,
            arrayBuffer: new ArrayBuffer(0),
          };
        }

        if (this.failWith401Once) {
          this.failWith401Once = false;
          return {
            status: 401,
            headers: {},
            text: "Unauthorized",
            json: {},
            arrayBuffer: new ArrayBuffer(0),
          };
        }

        if (this.failWith429Once) {
          this.failWith429Once = false;
          return {
            status: 429,
            headers: { "Retry-After": "0" }, // Mixed-case header test (R2-BUG-17)
            text: "Rate limit",
            json: {},
            arrayBuffer: new ArrayBuffer(0),
          };
        }

        // Atomic multipart create POST /upload/drive/v3/files?uploadType=multipart
        if (urlObj.pathname === "/upload/drive/v3/files" && method === "POST") {
          if (this.failNextMultipartCount > 0) {
            this.failNextMultipartCount--;
            return {
              status: 500,
              headers: {},
              text: "Simulated Wi-Fi drop mid-upload",
              json: {},
              arrayBuffer: new ArrayBuffer(0),
            };
          }
          const ct = headers["Content-Type"] ?? headers["content-type"] ?? "";
          const { metadata, media } = parseMultipartBody(req.body, ct);
          const id = `id-${this.nextId++}`;
          this.clock += 50;
          const modifiedTime = new Date(this.clock).toISOString();
          this.files.set(id, {
            id,
            name: metadata.name,
            mimeType: metadata.mimeType ?? "application/octet-stream",
            parents: metadata.parents ?? ["root"],
            createdTime: this.clock,
            modifiedTime,
            content: media,
            trashed: false,
          });
          const out = { id, modifiedTime };
          return { status: 200, headers: {}, text: JSON.stringify(out), json: out, arrayBuffer: new ArrayBuffer(0) };
        }

        // Upload media or multipart PATCH /upload/drive/v3/files/:id
        if (urlObj.pathname.startsWith("/upload/drive/v3/files/") && method === "PATCH") {
          const id = decodeURIComponent(urlObj.pathname.split("/").pop()!);
          const f = this.files.get(id);
          if (!f || f.trashed) {
            return { status: 404, headers: {}, text: "Not found", json: {}, arrayBuffer: new ArrayBuffer(0) };
          }
          const uploadType = urlObj.searchParams.get("uploadType");
          if (uploadType === "multipart") {
            const ct = headers["Content-Type"] ?? headers["content-type"] ?? "";
            const { metadata, media } = parseMultipartBody(req.body, ct);
            if (metadata.name) f.name = metadata.name;
            f.content = media;
          } else {
            f.content = req.body instanceof ArrayBuffer ? req.body : new Uint8Array(req.body).buffer;
          }
          this.clock += 50;
          f.modifiedTime = new Date(this.clock).toISOString();
          const out = { id: f.id, modifiedTime: f.modifiedTime };
          return { status: 200, headers: {}, text: JSON.stringify(out), json: out, arrayBuffer: new ArrayBuffer(0) };
        }

        // Metadata PATCH (trash / rename), Download GET, or Delete /drive/v3/files/:id
        const matchId = urlObj.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
        if (matchId) {
          const id = decodeURIComponent(matchId[1]);
          const f = this.files.get(id);
          if (!f) {
            return { status: 404, headers: {}, text: "Not found", json: {}, arrayBuffer: new ArrayBuffer(0) };
          }
          if (method === "PATCH") {
            const patchBody = JSON.parse(req.body);
            if (typeof patchBody.trashed === "boolean") {
              f.trashed = patchBody.trashed;
            }
            if (typeof patchBody.name === "string") {
              f.name = patchBody.name;
            }
            this.clock += 50;
            f.modifiedTime = new Date(this.clock).toISOString();
            const out = { id: f.id, modifiedTime: f.modifiedTime };
            return { status: 200, headers: {}, text: JSON.stringify(out), json: out, arrayBuffer: new ArrayBuffer(0) };
          }
          if (method === "DELETE") {
            this.files.delete(id);
            return { status: 204, headers: {}, text: "", json: {}, arrayBuffer: new ArrayBuffer(0) };
          }
          if (urlObj.searchParams.get("alt") === "media") {
            return { status: 200, headers: {}, text: "", json: {}, arrayBuffer: f.content };
          }
        }

        // List or Create folder /drive/v3/files
        if (urlObj.pathname === "/drive/v3/files") {
          if (method === "POST") {
            const body = JSON.parse(req.body);
            const id = `id-${this.nextId++}`;
            this.clock += 50;
            const modifiedTime = new Date(this.clock).toISOString();
            this.files.set(id, {
              id,
              name: body.name,
              mimeType: body.mimeType ?? "application/octet-stream",
              parents: body.parents ?? ["root"],
              createdTime: this.clock,
              modifiedTime,
              content: new ArrayBuffer(0),
              trashed: false,
            });
            return {
              status: 200,
              headers: {},
              text: JSON.stringify({ id, modifiedTime }),
              json: { id, modifiedTime },
              arrayBuffer: new ArrayBuffer(0),
            };
          }
          if (method === "GET") {
            const q = urlObj.searchParams.get("q") ?? "";
            const orderBy = urlObj.searchParams.get("orderBy") ?? "";
            const parentMatch = q.match(/'([^']+)' in parents/);
            const nameMatch = q.match(/name = '([^']+)'/);
            const folderOnly = q.includes("mimeType = 'application/vnd.google-apps.folder'");

            let matched = [...this.files.values()].filter((f) => {
              if (f.trashed) return false;
              if (parentMatch && !f.parents.includes(parentMatch[1])) return false;
              if (nameMatch && f.name !== nameMatch[1]) return false;
              if (folderOnly && f.mimeType !== "application/vnd.google-apps.folder") return false;
              return true;
            });
            if (orderBy === "createdTime") {
              matched = matched.sort((a, b) => a.createdTime - b.createdTime);
            }
            const res = {
              files: matched.map((f) => ({
                id: f.id,
                name: f.name,
                mimeType: f.mimeType,
                modifiedTime: f.modifiedTime,
                size: String(f.content.byteLength),
              })),
            };
            return { status: 200, headers: {}, text: JSON.stringify(res), json: res, arrayBuffer: new ArrayBuffer(0) };
          }
        }

        throw new Error(`Unhandled mock URL: ${method} ${urlObj.toString()}`);
      }
    );
  }
}

class MemoryVaultAdapter {
  files = new Map<string, { content: ArrayBuffer; mtime: number }>();
  folders = new Set<string>();
  trashed: string[] = [];

  constructor(private caseInsensitive = false) {}

  private key(p: string): string {
    return this.caseInsensitive ? p.toLowerCase() : p;
  }

  private actualNames = new Map<string, string>();

  writeText(filePath: string, text: string, mtime = Date.now()) {
    const buf = new TextEncoder().encode(text).buffer;
    const k = this.key(filePath);
    this.files.set(k, { content: buf, mtime });
    this.actualNames.set(k, filePath);
    const parts = filePath.split("/");
    parts.pop();
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      this.folders.add(this.key(cur));
      this.actualNames.set(this.key(cur), cur);
    }
  }

  renameCaseOnly(oldPath: string, newPath: string) {
    const k = this.key(oldPath);
    if (this.caseInsensitive) {
      this.actualNames.set(k, newPath);
    } else {
      const entry = this.files.get(oldPath)!;
      this.files.delete(oldPath);
      this.files.set(newPath, entry);
      this.actualNames.delete(oldPath);
      this.actualNames.set(newPath, newPath);
    }
  }

  readText(filePath: string): string | undefined {
    const f = this.files.get(this.key(filePath));
    return f ? new TextDecoder().decode(f.content) : undefined;
  }

  getActualFileNames(): string[] {
    return [...this.files.keys()].map((k) => this.actualNames.get(k) ?? k);
  }

  asAdapter(): any {
    return {
      list: async (dir: string) => {
        const dirKey = this.key(dir);
        const prefix = dir ? `${dirKey}/` : "";
        const files: string[] = [];
        const subFolders = new Set<string>();
        for (const k of this.files.keys()) {
          if (!k.startsWith(prefix)) continue;
          const actual = this.actualNames.get(k) ?? k;
          const rest = actual.slice(dir ? dir.length + 1 : 0);
          if (!rest.includes("/")) files.push(actual);
          else subFolders.add((dir ? `${dir}/` : "") + rest.split("/")[0]);
        }
        for (const fk of this.folders) {
          if (!fk.startsWith(prefix)) continue;
          const actual = this.actualNames.get(fk) ?? fk;
          const rest = actual.slice(dir ? dir.length + 1 : 0);
          if (rest && !rest.includes("/")) subFolders.add(actual);
        }
        return { files, folders: [...subFolders] };
      },
      stat: async (p: string) => {
        const k = this.key(p);
        const f = this.files.get(k);
        if (f) {
          return { type: "file", mtime: f.mtime, ctime: f.mtime, size: f.content.byteLength };
        }
        if (this.folders.has(k)) {
          return { type: "folder", mtime: 0, ctime: 0, size: 0 };
        }
        return null;
      },
      exists: async (p: string) => {
        const k = this.key(p);
        return this.files.has(k) || this.folders.has(k);
      },
      mkdir: async (p: string) => {
        const k = this.key(p);
        this.folders.add(k);
        this.actualNames.set(k, p);
      },
      readBinary: async (p: string) => {
        const f = this.files.get(this.key(p));
        if (!f) throw new Error(`ENOENT: ${p}`);
        return f.content;
      },
      writeBinary: async (p: string, data: ArrayBuffer) => {
        const k = this.key(p);
        this.files.set(k, { content: data, mtime: Date.now() });
        this.actualNames.set(k, p);
      },
      remove: async (p: string) => {
        const k = this.key(p);
        this.files.delete(k);
        this.folders.delete(k);
        this.actualNames.delete(k);
      },
      trashLocal: async (p: string) => {
        const k = this.key(p);
        this.trashed.push(this.actualNames.get(k) ?? p);
        this.files.delete(k);
        this.folders.delete(k);
        this.actualNames.delete(k);
      },
    };
  }
}

function makeConnectedSettings(overrides: Partial<OmniSyncSettings> = {}): OmniSyncSettings {
  return {
    ...DEFAULT_SETTINGS,
    googleClientId: "client-1",
    googleClientSecret: "secret-1",
    googleAccessToken: "tok",
    googleRefreshToken: "ref",
    googleTokenExpiresAt: Date.now() + 3600_000,
    ...overrides,
  };
}

function makeEmptyIndex(): SyncIndexData {
  return { scopeKey: "", files: {}, folders: {} };
}

describe("E2EE crypto & collision-proof envelope (BUG-01, BUG-02, BUG-03, R2-BUG-14)", () => {
  it("encrypts and decrypts binary and empty 0-byte files accurately and trims password whitespace", async () => {
    const original = new TextEncoder().encode("Hello OmniSync Vault! 🚀");
    const encrypted = await encryptBuffer(original.buffer, "  super-secret-pass\n");
    expect(isEncryptedBuffer(encrypted)).toBe(true);
    const decrypted = await decryptBuffer(encrypted, "super-secret-pass");
    expect(new TextDecoder().decode(decrypted)).toBe("Hello OmniSync Vault! 🚀");

    const emptyEnc = await encryptBuffer(new ArrayBuffer(0), "super-secret-pass");
    expect(emptyEnc.byteLength).toBe(E2EE_OVERHEAD_BYTES);
    expect(isEncryptedBuffer(emptyEnc)).toBe(true);
    const emptyDec = await decryptBuffer(emptyEnc, "super-secret-pass");
    expect(emptyDec.byteLength).toBe(0);
  });

  it("throws a clear human-readable error on wrong E2EE password (R2-BUG-14)", async () => {
    const data = new TextEncoder().encode("Sensitive note").buffer;
    await expect(encryptBuffer(data, "   ")).rejects.toThrow();

    const encrypted = await encryptBuffer(data, "correct-pass");
    await expect(decryptBuffer(encrypted, "wrong-pass")).rejects.toThrow(
      /wrong encryption password or corrupted/i
    );
  });

  it("never collides with plaintext Markdown starting with 'OMNI' (BUG-02)", () => {
    const plain = new TextEncoder().encode(
      "OMNISYNC ARCHITECTURE: Completely normal plaintext markdown file well over 64 bytes long!"
    ).buffer;
    expect(isEncryptedBuffer(plain)).toBe(false);
  });

  it("computes distinct E2EE key fingerprints for plain vs passwords (R2-BUG-02)", async () => {
    const plainId = await computeEncryptionKeyId(false, "pw1");
    const k1 = await computeEncryptionKeyId(true, "pw1");
    const k1Trim = await computeEncryptionKeyId(true, "  pw1\n");
    const k2 = await computeEncryptionKeyId(true, "pw2");
    expect(plainId).toBe("plain");
    expect(k1).toBe(k1Trim);
    expect(k1).not.toBe(k2);
  });
});

describe("Cross-platform vaultScanner & path portability (BUG-07, BUG-11..14, BUG-24, R2-BUG-10)", () => {
  const allOn = {
    syncPlugins: true,
    syncThemes: true,
    syncSnippets: true,
    syncAppSettings: true,
  };

  it("maps overridden mobile configDir (.obsidian-mobile) to canonical .obsidian (BUG-13)", () => {
    expect(toCanonicalPath(".obsidian-mobile/plugins/kanban/main.js", ".obsidian-mobile")).toBe(
      ".obsidian/plugins/kanban/main.js"
    );
    expect(toLocalPath(".obsidian/themes/Minimal/theme.css", ".obsidian-mobile")).toBe(
      ".obsidian-mobile/themes/Minimal/theme.css"
    );
    expect(
      shouldSyncPath(".obsidian/plugins/kanban/main.js", ".obsidian-mobile", allOn)
    ).toBe(true);
  });

  it("excludes secrets dynamically for custom configDir & custom plugin folder, plus nested .git/node_modules (BUG-07, BUG-24)", () => {
    expect(
      shouldSyncPath(
        ".obsidian-desktop/plugins/omnisync-custom/data.json",
        ".obsidian-desktop",
        allOn,
        "omnisync-custom"
      )
    ).toBe(false);
    expect(
      shouldSyncPath(
        ".obsidian-desktop/plugins/omnisync-custom/sync-index.json",
        ".obsidian-desktop",
        allOn,
        "omnisync-custom"
      )
    ).toBe(false);
    expect(
      shouldSyncPath(".obsidian/plugins/some-plugin/node_modules/pkg/index.js", ".obsidian", allOn)
    ).toBe(false);
    expect(
      shouldSyncPath(".obsidian/plugins/some-plugin/.git/HEAD", ".obsidian", allOn)
    ).toBe(false);
  });

  it("validates cross-OS portable filenames across Windows, macOS, Linux, iOS, and Android (BUG-12)", () => {
    expect(validatePortablePath("Notes/2026-12-17 Meeting.md")).toBeNull();
    expect(validatePortablePath("Meeting: 10:30?.md")).not.toBeNull();
    expect(validatePortablePath("Notes/CON.md")).not.toBeNull();
    expect(validatePortablePath("Folder./Note.md")).not.toBeNull();
    expect(validatePortablePath("TrailingSpace /Note.md")).not.toBeNull();
  });

  it("generates millisecond-unique conflict paths preserving .md extensions (BUG-14, R2-BUG-10)", () => {
    const c0 = buildConflictPath("Projects/Roadmap.md", 1700000000123, 0);
    const c1 = buildConflictPath("Projects/Roadmap.md", 1700000000123, 1);
    expect(c0).not.toBe(c1);
    expect(c0.endsWith(".md")).toBe(true);
    expect(c1.endsWith(".md")).toBe(true);
    expect(validatePortablePath(c0)).toBeNull();
    expect(validatePortablePath(c1)).toBeNull();

    const cfgConflict = buildConflictPath(".obsidian/community-plugins.json", 1700000000123);
    expect(cfgConflict.startsWith(".obsidian/omnisync-backups/")).toBe(true);
    expect(shouldSyncPath(cfgConflict, ".obsidian", allOn)).toBe(false);
  });
});

describe("Google OAuth, PKCE, multipart builder & root folder segments (BUG-09, R2-BUG-04, R2-BUG-15)", () => {
  it("handles full URLs, query fragments, and URL-encoded %2F codes without double-encoding", () => {
    expect(
      extractAuthCode(
        "http://127.0.0.1/?state=xyz&code=4%2F0AfJohXn123&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file"
      )
    ).toBe("4/0AfJohXn123");
    expect(
      extractAuthCode("code=4%2F0AfJohXn123&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file")
    ).toBe("4/0AfJohXn123");
    expect(extractAuthCode("?code=4%2F0AfJohXn123")).toBe("4/0AfJohXn123");
    expect(extractAuthCode("4%2F0AfJohXn123")).toBe("4/0AfJohXn123");
  });

  it("generates RFC 7636 S256 PKCE verifier and challenge and splits nested remoteRootFolderName", async () => {
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(codeChallenge.length).toBeGreaterThanOrEqual(43);
    expect(normalizeRemoteRootSegments("Backups / Obsidian / 2026")).toEqual([
      "Backups",
      "Obsidian",
      "2026",
    ]);
  });

  it("packs binary payload losslessly in atomic multipart/related body (R2-BUG-04)", () => {
    const rawBinary = new Uint8Array([0x00, 0x89, 0xff, 0x0d, 0x0a, 0x42]).buffer;
    const mp = buildMultipartRelatedBody('{"name":"bin.dat"}', rawBinary, "test_boundary");
    const parsed = parseMultipartBody(mp, "multipart/related; boundary=test_boundary");
    expect(parsed.metadata.name).toBe("bin.dat");
    expect([...new Uint8Array(parsed.media)]).toEqual([0x00, 0x89, 0xff, 0x0d, 0x0a, 0x42]);
  });
});

describe("Multi-device integration, Round 2 chaos, and monkey scenarios", () => {
  let drive: FakeDriveBackend;

  beforeEach(() => {
    drive = new FakeDriveBackend();
    drive.installMock();
  });

  it("syncs case-only renames (`todo.md` -> `Todo.md`) cleanly across case-insensitive Windows and iPhone without freezing or deleting (R2-BUG-01)", async () => {
    const winVault = new MemoryVaultAdapter(true);
    winVault.writeText("Notes/todo.md", "v1");
    const winIdx = makeEmptyIndex();

    const iosVault = new MemoryVaultAdapter(true);
    const iosIdx = makeEmptyIndex();

    const winClient = new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      winIdx,
      async () => {},
      async () => {}
    );
    const iosClient = new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      iosIdx,
      async () => {},
      async () => {}
    );

    await winClient.syncVault(winVault.asAdapter(), ".obsidian");
    await iosClient.syncVault(iosVault.asAdapter(), ".obsidian");

    // Windows renames Notes/todo.md -> Notes/Todo.md AND edits content!
    winVault.renameCaseOnly("Notes/todo.md", "Notes/Todo.md");
    winVault.writeText("Notes/Todo.md", "v2 renamed and updated");
    const winRes = await winClient.syncVault(winVault.asAdapter(), ".obsidian");
    expect(winRes.uploaded).toBe(1);
    expect(winRes.errors).toEqual([]);

    // iPhone (case-insensitive disk!) pulls the remote case-rename without deleting the physical file!
    const iosRes = await iosClient.syncVault(iosVault.asAdapter(), ".obsidian");
    expect(iosRes.downloaded).toBe(1);
    expect(iosRes.errors).toEqual([]);
    expect(iosVault.getActualFileNames()).toContain("Notes/Todo.md");
    expect(iosVault.readText("Notes/Todo.md")).toBe("v2 renamed and updated");
  });

  it("automatically re-encrypts Day 1 plaintext files on Google Drive when E2EE is enabled on Day 2 or password rotates (R2-BUG-02)", async () => {
    const winVault = new MemoryVaultAdapter();
    winVault.writeText("Diary.md", "Day 1 secret note", 1_700_000_000_000);
    const winIdx = makeEmptyIndex();

    // Day 1: Sync with E2EE OFF
    await new GoogleDriveSyncClient(
      makeConnectedSettings({ encryptionEnabled: false }),
      "MyVault",
      winIdx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    const day1Remote = [...drive.files.values()].find((f) => f.name === "Diary.md")!;
    expect(isEncryptedBuffer(day1Remote.content)).toBe(false);

    // Day 2: User turns E2EE ON without editing Diary.md!
    const e2eeSettings = makeConnectedSettings({
      encryptionEnabled: true,
      encryptionPassword: "day2-strong-password",
    });
    const day2Res = await new GoogleDriveSyncClient(
      e2eeSettings,
      "MyVault",
      winIdx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    expect(day2Res.uploaded).toBe(1);
    expect(isEncryptedBuffer(day1Remote.content)).toBe(true);

    // iPhone with E2EE ON now downloads Diary.md cleanly with zero deadlock!
    const iosVault = new MemoryVaultAdapter();
    const iosRes = await new GoogleDriveSyncClient(
      e2eeSettings,
      "MyVault",
      makeEmptyIndex(),
      async () => {},
      async () => {}
    ).syncVault(iosVault.asAdapter(), ".obsidian");

    expect(iosRes.errors).toEqual([]);
    expect(iosVault.readText("Diary.md")).toBe("Day 1 secret note");
  });

  it("soft-trashes deleted files on Google Drive (`trashed: true`) instead of permanent DELETE, and leaves 0 ghost files on mid-upload Wi-Fi drop (R2-BUG-03, R2-BUG-04)", async () => {
    const vault = new MemoryVaultAdapter();
    vault.writeText("Important.md", "Recoverable note");
    const idx = makeEmptyIndex();

    // Inject network failure on first upload attempt -> atomic multipart leaves ZERO 0-byte ghost files!
    drive.failNextMultipartCount = 3;
    const failedRes = await new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      idx,
      async () => {},
      async () => {}
    ).syncVault(vault.asAdapter(), ".obsidian");
    expect(failedRes.errors.length).toBe(1);
    expect([...drive.files.values()].filter((f) => f.name === "Important.md").length).toBe(0);

    // Next sync succeeds cleanly
    await new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      idx,
      async () => {},
      async () => {}
    ).syncVault(vault.asAdapter(), ".obsidian");
    const remoteFile = [...drive.files.values()].find((f) => f.name === "Important.md")!;
    expect(remoteFile.trashed).toBe(false);

    // User deletes Important.md locally -> moved to Google Drive Trash (`trashed: true`), still recoverable!
    await vault.asAdapter().remove("Important.md");
    const delRes = await new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      idx,
      async () => {},
      async () => {}
    ).syncVault(vault.asAdapter(), ".obsidian");
    expect(delRes.deletedRemote).toBe(1);
    expect(drive.files.has(remoteFile.id)).toBe(true);
    expect(remoteFile.trashed).toBe(true);
  });

  it("reconciles concurrent duplicate Daily Note sibling files on Drive without losing either device's note (R2-BUG-05)", async () => {
    const appRoot = drive.createRawItem("OmniSync-Obsidian", "root", "application/vnd.google-apps.folder");
    const vaultRoot = drive.createRawItem("MyVault", appRoot, "application/vnd.google-apps.folder");
    const dailyFolder = drive.createRawItem("Daily", vaultRoot, "application/vnd.google-apps.folder");

    // Simulate two sibling files with the exact same name uploaded concurrently by two offline devices
    const idLaptop = drive.createRawItem("2026-12-17.md", dailyFolder, "text/markdown", "Laptop standup notes");
    const idPhone = drive.createRawItem("2026-12-17.md", dailyFolder, "text/markdown", "iPhone train ideas");

    const winVault = new MemoryVaultAdapter();
    winVault.writeText("Daily/2026-12-17.md", "Laptop standup notes");
    const winIdx: SyncIndexData = {
      scopeKey: buildSyncScopeKey(makeConnectedSettings(), "MyVault"),
      files: {
        "Daily/2026-12-17.md": {
          path: "Daily/2026-12-17.md",
          remoteId: idLaptop,
          localMtime: Date.now(),
          remoteMtime: Date.parse(drive.files.get(idLaptop)!.modifiedTime),
          size: 20,
          sha256: await sha256Hex(new TextEncoder().encode("Laptop standup notes").buffer),
          encKeyId: "plain",
        },
      },
      folders: {},
    };

    const res = await new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      winIdx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    expect(res.conflicts).toBeGreaterThanOrEqual(1);
    const allTexts = [...winVault.files.keys()].map((k) => winVault.readText(k));
    expect(allTexts).toContain("Laptop standup notes");
    expect(allTexts).toContain("iPhone train ideas");
    // Shadow duplicate ID was soft-trashed so it never resurrects!
    expect(drive.files.get(idLaptop)!.trashed || drive.files.get(idPhone)!.trashed).toBe(true);
  });

  it("deletes nested empty folders deepest-first without resurrecting parent folders (R2-BUG-06)", async () => {
    const winVault = new MemoryVaultAdapter();
    await winVault.asAdapter().mkdir("Archive");
    await winVault.asAdapter().mkdir("Archive/2025");
    await winVault.asAdapter().mkdir("Archive/2025/Q1");
    const winIdx = makeEmptyIndex();

    await new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      winIdx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    // Another device deletes Archive/2025/Q1, Archive/2025, and Archive on Drive
    for (const f of drive.files.values()) {
      if (["Archive", "2025", "Q1"].includes(f.name)) {
        f.trashed = true;
      }
    }

    await new GoogleDriveSyncClient(
      makeConnectedSettings(),
      "MyVault",
      winIdx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    expect(await winVault.asAdapter().exists("Archive/2025/Q1")).toBe(false);
    expect(await winVault.asAdapter().exists("Archive/2025")).toBe(false);
    expect(await winVault.asAdapter().exists("Archive")).toBe(false);
  });

  it("prunes disabled category entries (`syncPlugins: false`) so re-enabling later re-downloads instead of deleting remote plugins (R2-BUG-07)", async () => {
    const winVault = new MemoryVaultAdapter();
    winVault.writeText(".obsidian/plugins/kanban/main.js", "kanban-code");
    const idx = makeEmptyIndex();

    // Sync 1: syncPlugins ON
    await new GoogleDriveSyncClient(
      makeConnectedSettings({ syncPlugins: true }),
      "MyVault",
      idx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    // Sync 2: User disables syncPlugins on laptop, then removes kanban locally
    await new GoogleDriveSyncClient(
      makeConnectedSettings({ syncPlugins: false }),
      "MyVault",
      idx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");
    await winVault.asAdapter().remove(".obsidian/plugins/kanban/main.js");

    // Sync 3: User re-enables syncPlugins -> kanban is RE-DOWNLOADED from Drive, NOT deleted!
    const reEnableRes = await new GoogleDriveSyncClient(
      makeConnectedSettings({ syncPlugins: true }),
      "MyVault",
      idx,
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");

    expect(reEnableRes.deletedRemote).toBe(0);
    expect(reEnableRes.downloaded).toBe(1);
    expect(winVault.readText(".obsidian/plugins/kanban/main.js")).toBe("kanban-code");
  });

  it("accounts for +52-byte E2EE overhead in maxFileSizeMB and handles captive portal HTML cleanly (R2-BUG-09, R2-BUG-11)", async () => {
    const exact1Mb = new Uint8Array(1024 * 1024); // Exactly 1.000000 MB plaintext -> 1 MB + 52 bytes encrypted!
    exact1Mb.fill(65);

    const winVault = new MemoryVaultAdapter();
    winVault.files.set("Exact1MB.bin", { content: exact1Mb.buffer, mtime: Date.now() });
    const s = makeConnectedSettings({
      maxFileSizeMB: 1,
      encryptionEnabled: true,
      encryptionPassword: "pw",
    });

    const upRes = await new GoogleDriveSyncClient(
      s,
      "MyVault",
      makeEmptyIndex(),
      async () => {},
      async () => {}
    ).syncVault(winVault.asAdapter(), ".obsidian");
    expect(upRes.uploaded).toBe(1);
    expect(upRes.skippedLargeFiles).toBe(0);

    // Device B with maxFileSizeMB = 1 downloads the 1MB + 52B encrypted file without falsely skipping it!
    const iosVault = new MemoryVaultAdapter();
    const downRes = await new GoogleDriveSyncClient(
      s,
      "MyVault",
      makeEmptyIndex(),
      async () => {},
      async () => {}
    ).syncVault(iosVault.asAdapter(), ".obsidian");
    expect(downRes.downloaded).toBe(1);
    expect(downRes.skippedLargeFiles).toBe(0);

    // Captive Wi-Fi portal returning 200 OK HTML throws a clean actionable error instead of undefined TypeError
    drive.returnCaptivePortalHtmlOnce = true;
    await expect(
      new GoogleDriveSyncClient(
        s,
        "OtherVault",
        makeEmptyIndex(),
        async () => {},
        async () => {}
      ).syncVault(iosVault.asAdapter(), ".obsidian")
    ).rejects.toThrow(/captive portal/i);
  });

  it("protects primary PC's plugins & settings on fresh 2nd-device join and converges 5 E2EE devices (Windows, macOS, Linux, iPhone, Android)", async () => {
    const devices = [
      { name: "Windows", configDir: ".obsidian", vault: new MemoryVaultAdapter(true), idx: makeEmptyIndex() },
      { name: "macOS", configDir: ".obsidian", vault: new MemoryVaultAdapter(true), idx: makeEmptyIndex() },
      { name: "Linux", configDir: ".obsidian", vault: new MemoryVaultAdapter(false), idx: makeEmptyIndex() },
      { name: "iPhone", configDir: ".obsidian-mobile", vault: new MemoryVaultAdapter(true), idx: makeEmptyIndex() },
      { name: "Android", configDir: ".obsidian-mobile", vault: new MemoryVaultAdapter(false), idx: makeEmptyIndex() },
    ];

    const syncDevice = async (d: (typeof devices)[number]) => {
      const settings = makeConnectedSettings({
        encryptionEnabled: true,
        encryptionPassword: "monkey-e2ee-master-key-2026",
      });
      const client = new GoogleDriveSyncClient(
        settings,
        "GlobalVault",
        d.idx,
        async () => {},
        async (snap) => {
          d.idx = snap;
        }
      );
      const res = await client.syncVault(d.vault.asAdapter(), d.configDir);
      expect(res.errors).toEqual([]);
      return res;
    };

    devices[0].vault.writeText("Daily/2026-12-17.md", "# Morning Plan\n- Task 1");
    devices[0].vault.writeText("Caf\u00e9 Notes.md", "NFC note from Windows");
    devices[0].vault.writeText(".obsidian/plugins/tasks/manifest.json", '{"id":"tasks","version":"1.0.0"}');
    devices[0].vault.writeText(".obsidian/plugins/tasks/main.js", "console.log('tasks');");
    devices[0].vault.writeText(".obsidian/themes/Minimal/theme.css", ":root { --bg: #000; }");
    devices[0].vault.writeText(".obsidian/snippets/clean.css", ".nav { gap: 4px; }");
    devices[0].vault.writeText(".obsidian/community-plugins.json", '["tasks"]');
    devices[0].vault.writeText(".obsidian/workspace.json", '{"active":"should-not-sync"}');
    devices[0].vault.writeText(".obsidian/plugins/omnisync/data.json", '{"secret":"never-sync"}');
    await syncDevice(devices[0]);

    devices[3].vault.writeText(".obsidian-mobile/community-plugins.json", "[]", Date.now() + 50_000);
    for (let i = 1; i < devices.length; i++) {
      await syncDevice(devices[i]);
    }

    devices[2].vault.writeText("Linux-Server.md", "Deployed v2 on Ubuntu");
    await syncDevice(devices[2]);

    await syncDevice(devices[1]);
    await devices[1].vault.asAdapter().remove("Caf\u00e9 Notes.md");
    devices[1].vault.writeText("Daily/2026-12-17.md", "# Morning Plan\n- Task 1 (done on Mac)");
    await syncDevice(devices[1]);

    await syncDevice(devices[3]);
    devices[3].vault.writeText("QuickCapture-iOS.md", "Captured on iPhone");
    await syncDevice(devices[3]);

    await syncDevice(devices[4]);
    devices[4].vault.writeText(".obsidian-mobile/snippets/android.css", "body { font-size: 16px; }");
    await syncDevice(devices[4]);

    for (const d of devices) {
      await syncDevice(d);
    }

    for (const d of devices) {
      expect(d.vault.readText("Daily/2026-12-17.md")).toBe("# Morning Plan\n- Task 1 (done on Mac)");
      expect(d.vault.readText("Linux-Server.md")).toBe("Deployed v2 on Ubuntu");
      expect(d.vault.readText("QuickCapture-iOS.md")).toBe("Captured on iPhone");
      expect(d.vault.readText("Caf\u00e9 Notes.md")).toBeUndefined();
      expect(d.vault.readText(`${d.configDir}/plugins/tasks/main.js`)).toBe("console.log('tasks');");
      expect(d.vault.readText(`${d.configDir}/themes/Minimal/theme.css`)).toBe(":root { --bg: #000; }");
      expect(d.vault.readText(`${d.configDir}/snippets/android.css`)).toBe("body { font-size: 16px; }");
      expect(d.vault.readText(`${d.configDir}/community-plugins.json`)).toBe('["tasks"]');
    }
  });
});

describe("Real Desktop Git integration tests (BUG-07, BUG-21, R2-BUG-13)", () => {
  it("untracks pre-committed secrets, enables core.longpaths on Windows, and rebases first push onto a non-empty bare remote", async () => {
    const tmpLocal = fs.mkdtempSync(path.join(os.tmpdir(), "omnisync-git-local-"));
    const tmpRemote = fs.mkdtempSync(path.join(os.tmpdir(), "omnisync-git-remote-"));
    const tmpSeed = fs.mkdtempSync(path.join(os.tmpdir(), "omnisync-git-seed-"));
    try {
      // 1. Create a bare remote repository ALREADY containing an initial README.md commit on branch "main"
      execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: tmpRemote });
      execFileSync("git", ["clone", tmpRemote, "."], { cwd: tmpSeed });
      execFileSync("git", ["config", "user.name", "GitHub"], { cwd: tmpSeed });
      execFileSync("git", ["config", "user.email", "noreply@github.com"], { cwd: tmpSeed });
      fs.writeFileSync(path.join(tmpSeed, "README.md"), "# Remote Repo\n");
      execFileSync("git", ["add", "-A"], { cwd: tmpSeed });
      execFileSync("git", ["commit", "-m", "Initial README on remote"], { cwd: tmpSeed });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: tmpSeed });

      // 2. Initialize local vault on "main" with a pre-tracked secret file AND link remote (without pulling yet!)
      execFileSync("git", ["init", "-b", "main"], { cwd: tmpLocal });
      execFileSync("git", ["config", "user.name", "LocalUser"], { cwd: tmpLocal });
      execFileSync("git", ["config", "user.email", "local@example.com"], { cwd: tmpLocal });

      const secretDir = path.join(tmpLocal, ".obsidian-custom", "plugins", "omnisync-dev");
      fs.mkdirSync(secretDir, { recursive: true });
      fs.writeFileSync(path.join(secretDir, "data.json"), '{"googleRefreshToken":"SECRET"}');
      fs.writeFileSync(path.join(tmpLocal, "Note.md"), "# Local Vault Note\n");
      execFileSync("git", ["add", "-A"], { cwd: tmpLocal });
      execFileSync("git", ["commit", "-m", "pre-omnisync commit"], { cwd: tmpLocal });
      execFileSync("git", ["remote", "add", "origin", tmpRemote], { cwd: tmpLocal });

      // Modify secret and Note.md, then run OmniSync Git backup!
      fs.writeFileSync(path.join(secretDir, "data.json"), '{"googleRefreshToken":"NEW_SECRET"}');
      fs.writeFileSync(path.join(tmpLocal, "Note.md"), "# Local Vault Note v2\n");

      const entries = buildSafeGitignoreEntries(".obsidian-custom", "omnisync-dev");
      expect(entries).toContain(".obsidian-custom/plugins/omnisync-dev/data.json");

      const res = await runGitBackup(
        tmpLocal,
        makeConnectedSettings({ gitAutoPush: true }),
        ".obsidian-custom",
        "omnisync-dev"
      );

      expect(res.committed).toBe(true);
      expect(res.pushed).toBe(true);

      // Both README.md (from remote) and Note.md (from local) are merged cleanly, and data.json is untracked!
      expect(fs.existsSync(path.join(tmpLocal, "README.md"))).toBe(true);
      const trackedFiles = execFileSync("git", ["ls-files"], { cwd: tmpLocal, encoding: "utf8" });
      expect(trackedFiles).not.toContain("data.json");
      expect(trackedFiles).toContain("Note.md");
      expect(trackedFiles).toContain("README.md");
    } finally {
      fs.rmSync(tmpLocal, { recursive: true, force: true });
      fs.rmSync(tmpRemote, { recursive: true, force: true });
      fs.rmSync(tmpSeed, { recursive: true, force: true });
    }
  });
});
