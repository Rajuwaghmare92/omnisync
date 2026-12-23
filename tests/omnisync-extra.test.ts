import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeTransferBundle,
  decryptBuffer,
  encodeTransferBundle,
  encryptBuffer,
  isEncryptedBuffer,
  isPinProtectedBundle,
} from "../src/crypto";
import {
  buildDiagnosticReport,
  formatErrorWithHint,
  getActionableErrorHint,
  isPluginExcluded,
  redactSecrets,
  toggleExcludedPluginPath,
  validateGoogleClientId,
  validateGoogleClientSecret,
} from "../src/diagnostics";
import { initializeGitRepository, runGitBackup } from "../src/gitBackup";
import { GoogleDriveSyncClient } from "../src/googleDrive";
import { DEFAULT_SETTINGS, type OmniSyncSettings, type SyncIndexData } from "../src/types";
import { shouldSyncPath } from "../src/vaultScanner";
import * as obsidianMock from "./obsidian-mock";

class PaginatedDriveMock {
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
  nextId = 1;
  clock = 1_700_000_000_000;
  pageLimit = 3; // Force multi-page nextPageToken pagination even with small test sets!
  forceNextPatch404 = false;

  install() {
    vi.spyOn(obsidianMock, "requestUrl").mockImplementation(async (req: any): Promise<any> => {
      const u = new URL(typeof req === "string" ? req : req.url);
      const m = (req.method ?? "GET").toUpperCase();
      const headers: Record<string, string> = req.headers ?? {};
      const reply = (status: number, json: any, arrayBuffer = new ArrayBuffer(0)) => ({
        status,
        headers: {},
        text: status === 204 ? "" : JSON.stringify(json),
        json,
        arrayBuffer,
      });

      if (u.pathname === "/upload/drive/v3/files" && m === "POST") {
        const ct = headers["Content-Type"] ?? headers["content-type"] ?? "";
        const boundary = ct.match(/boundary=([^\s;]+)/i)![1];
        const bytes = new Uint8Array(req.body);
        const latin1 = Buffer.from(bytes).toString("latin1");
        const p1 = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`;
        const p2 = `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
        const end = `\r\n--${boundary}--`;
        const meta = JSON.parse(
          new TextDecoder().decode(
            bytes.slice(latin1.indexOf(p1) + p1.length, latin1.indexOf(p2))
          )
        );
        const media = bytes.slice(latin1.indexOf(p2) + p2.length, latin1.lastIndexOf(end)).buffer;
        const id = `id-${this.nextId++}`;
        this.clock += 50;
        const modifiedTime = new Date(this.clock).toISOString();
        this.files.set(id, {
          id,
          name: meta.name,
          mimeType: meta.mimeType ?? "application/octet-stream",
          parents: meta.parents ?? ["root"],
          createdTime: this.clock,
          modifiedTime,
          content: media,
          trashed: false,
        });
        return reply(200, { id, modifiedTime });
      }

      if (u.pathname.startsWith("/upload/drive/v3/files/") && m === "PATCH") {
        if (this.forceNextPatch404) {
          this.forceNextPatch404 = false;
          return reply(404, { error: "notFound" });
        }
        const id = decodeURIComponent(u.pathname.split("/").pop()!);
        const f = this.files.get(id);
        if (!f || f.trashed) return reply(404, {});
        f.content = req.body instanceof ArrayBuffer ? req.body : new Uint8Array(req.body).buffer;
        this.clock += 50;
        f.modifiedTime = new Date(this.clock).toISOString();
        return reply(200, { id: f.id, modifiedTime: f.modifiedTime });
      }

      const matchId = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
      if (matchId) {
        const id = decodeURIComponent(matchId[1]);
        const f = this.files.get(id);
        if (!f) return reply(404, {});
        if (m === "PATCH") {
          const b = JSON.parse(req.body);
          if (typeof b.trashed === "boolean") f.trashed = b.trashed;
          return reply(200, { id: f.id, modifiedTime: f.modifiedTime });
        }
        if (u.searchParams.get("alt") === "media") {
          return reply(200, {}, f.content);
        }
      }

      if (u.pathname === "/drive/v3/files" && m === "POST") {
        const b = JSON.parse(req.body);
        const id = `id-${this.nextId++}`;
        this.clock += 50;
        const modifiedTime = new Date(this.clock).toISOString();
        this.files.set(id, {
          id,
          name: b.name,
          mimeType: b.mimeType ?? "application/octet-stream",
          parents: b.parents ?? ["root"],
          createdTime: this.clock,
          modifiedTime,
          content: new ArrayBuffer(0),
          trashed: false,
        });
        return reply(200, { id, modifiedTime });
      }

      if (u.pathname === "/drive/v3/files" && m === "GET") {
        const q = u.searchParams.get("q") ?? "";
        const parentMatch = q.match(/'([^']+)' in parents/);
        const nameMatch = q.match(/name = '([^']+)'/);
        const folderOnly = q.includes("mimeType = 'application/vnd.google-apps.folder'");
        const offset = Number(u.searchParams.get("pageToken") ?? 0);

        const matched = [...this.files.values()].filter((f) => {
          if (f.trashed) return false;
          if (parentMatch && !f.parents.includes(parentMatch[1])) return false;
          if (nameMatch && f.name !== nameMatch[1]) return false;
          if (folderOnly && f.mimeType !== "application/vnd.google-apps.folder") return false;
          return true;
        });

        const slice = matched.slice(offset, offset + this.pageLimit);
        const nextPageToken =
          offset + this.pageLimit < matched.length ? String(offset + this.pageLimit) : undefined;

        return reply(200, {
          ...(nextPageToken ? { nextPageToken } : {}),
          files: slice.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            modifiedTime: f.modifiedTime,
            size: String(f.content.byteLength),
          })),
        });
      }

      throw new Error(`Unhandled: ${m} ${u.toString()}`);
    });
  }
}

class SimpleAdapter {
  files = new Map<string, { content: ArrayBuffer; mtime: number }>();
  folders = new Set<string>();

  writeText(p: string, text: string) {
    this.files.set(p, { content: new TextEncoder().encode(text).buffer, mtime: Date.now() });
    const parts = p.split("/");
    parts.pop();
    let cur = "";
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      this.folders.add(cur);
    }
  }

  readText(p: string): string | undefined {
    const f = this.files.get(p);
    return f ? new TextDecoder().decode(f.content) : undefined;
  }

  asAdapter(): any {
    return {
      list: async (dir: string) => {
        const prefix = dir ? `${dir}/` : "";
        const files: string[] = [];
        const folders = new Set<string>();
        for (const k of this.files.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (!rest.includes("/")) files.push(k);
          else folders.add(prefix + rest.split("/")[0]);
        }
        for (const f of this.folders) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          if (rest && !rest.includes("/")) folders.add(f);
        }
        return { files, folders: [...folders] };
      },
      stat: async (p: string) => {
        const f = this.files.get(p);
        if (f) return { type: "file", mtime: f.mtime, ctime: f.mtime, size: f.content.byteLength };
        if (this.folders.has(p)) return { type: "folder", mtime: 0, ctime: 0, size: 0 };
        return null;
      },
      exists: async (p: string) => this.files.has(p) || this.folders.has(p),
      mkdir: async (p: string) => {
        this.folders.add(p);
      },
      readBinary: async (p: string) => this.files.get(p)!.content,
      writeBinary: async (p: string, d: ArrayBuffer) => {
        this.files.set(p, { content: d, mtime: Date.now() });
      },
      remove: async (p: string) => {
        this.files.delete(p);
        this.folders.delete(p);
      },
      trashLocal: async (p: string) => {
        this.files.delete(p);
        this.folders.delete(p);
      },
    };
  }
}

function makeSettings(overrides: Partial<OmniSyncSettings> = {}): OmniSyncSettings {
  return {
    ...DEFAULT_SETTINGS,
    googleClientId: "cid",
    googleClientSecret: "csec",
    googleAccessToken: "tok",
    googleRefreshToken: "ref",
    googleTokenExpiresAt: Date.now() + 3600_000,
    ...overrides,
  };
}

describe("Additional Real-World Scale & Failure Scenarios", () => {
  let drive: PaginatedDriveMock;

  beforeEach(() => {
    drive = new PaginatedDriveMock();
    drive.install();
  });

  it("paginates multi-page Drive listings via nextPageToken without dropping files", async () => {
    const win = new SimpleAdapter();
    for (let i = 1; i <= 10; i++) {
      win.writeText(`Note-${i}.md`, `Body ${i}`);
    }
    await new GoogleDriveSyncClient(
      makeSettings(),
      "BigVault",
      { scopeKey: "", files: {}, folders: {} },
      async () => { },
      async () => { }
    ).syncVault(win.asAdapter(), ".obsidian");

    const ios = new SimpleAdapter();
    const res = await new GoogleDriveSyncClient(
      makeSettings(),
      "BigVault",
      { scopeKey: "", files: {}, folders: {} },
      async () => { },
      async () => { }
    ).syncVault(ios.asAdapter(), ".obsidian");

    expect(res.errors).toEqual([]);
    expect(res.downloaded).toBe(10);
    for (let i = 1; i <= 10; i++) {
      expect(ios.readText(`Note-${i}.md`)).toBe(`Body ${i}`);
    }
  });

  it("blocks mass deletions above maxDeletionsPerSync and allows them when limit is raised", async () => {
    const win = new SimpleAdapter();
    for (let i = 1; i <= 5; i++) win.writeText(`Doc-${i}.md`, `Text ${i}`);
    const idx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };

    await new GoogleDriveSyncClient(
      makeSettings({ maxDeletionsPerSync: 3 }),
      "V",
      idx,
      async () => { },
      async () => { }
    ).syncVault(win.asAdapter(), ".obsidian");

    // Delete all 5 files locally
    for (let i = 1; i <= 5; i++) await win.asAdapter().remove(`Doc-${i}.md`);

    const blocked = await new GoogleDriveSyncClient(
      makeSettings({ maxDeletionsPerSync: 3 }),
      "V",
      idx,
      async () => { },
      async () => { }
    ).syncVault(win.asAdapter(), ".obsidian");

    expect(blocked.deletedRemote).toBe(0);
    expect(blocked.errors.some((e) => e.includes("Safety guard: blocked 5 remote deletions"))).toBe(true);

    // Raise limit to 10 -> deletions succeed cleanly
    const allowed = await new GoogleDriveSyncClient(
      makeSettings({ maxDeletionsPerSync: 10 }),
      "V",
      idx,
      async () => { },
      async () => { }
    ).syncVault(win.asAdapter(), ".obsidian");

    expect(allowed.errors).toEqual([]);
    expect(allowed.deletedRemote).toBe(5);
  });

  it("recovers cleanly when a remote file was deleted externally on Drive (404 on PATCH) and verifies testConnection()", async () => {
    const win = new SimpleAdapter();
    win.writeText("Note.md", "v1");
    const idx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
    const client = new GoogleDriveSyncClient(
      makeSettings(),
      "V",
      idx,
      async () => { },
      async () => { }
    );
    expect(await client.testConnection()).toBe(true);
    await client.syncVault(win.asAdapter(), ".obsidian");

    // Edit locally, but simulate 404 on PATCH (user deleted file in Google Drive web UI)
    win.writeText("Note.md", "v2 recreated");
    drive.forceNextPatch404 = true;
    const res = await client.syncVault(win.asAdapter(), ".obsidian");
    expect(res.errors).toEqual([]);
    expect(res.uploaded).toBe(1);
  });

  it("handles E2EE password rotation across 2 devices and rejects truncated ciphertext safely", async () => {
    const buf = new TextEncoder().encode("Secret").buffer;
    const enc = await encryptBuffer(buf, "pw1");
    expect(isEncryptedBuffer(enc)).toBe(true);
    // Truncated ciphertext (< 52 bytes or corrupted tag) must throw
    await expect(decryptBuffer(enc.slice(0, enc.byteLength - 4), "pw1")).rejects.toThrow();

    const win = new SimpleAdapter();
    win.writeText("Key.md", "Rotated secret");
    const winIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };

    await new GoogleDriveSyncClient(
      makeSettings({ encryptionEnabled: true, encryptionPassword: "pw1" }),
      "V",
      winIdx,
      async () => { },
      async () => { }
    ).syncVault(win.asAdapter(), ".obsidian");

    // Rotate password to pw2 on Windows
    const rotRes = await new GoogleDriveSyncClient(
      makeSettings({ encryptionEnabled: true, encryptionPassword: "pw2" }),
      "V",
      winIdx,
      async () => { },
      async () => { }
    ).syncVault(win.asAdapter(), ".obsidian");
    expect(rotRes.uploaded).toBe(1);

    // iPhone with old pw1 gets clear error, then succeeds with pw2
    const ios = new SimpleAdapter();
    const failIos = await new GoogleDriveSyncClient(
      makeSettings({ encryptionEnabled: true, encryptionPassword: "pw1" }),
      "V",
      { scopeKey: "", files: {}, folders: {} },
      async () => { },
      async () => { }
    ).syncVault(ios.asAdapter(), ".obsidian");
    expect(failIos.errors.some((e) => e.includes("wrong encryption password"))).toBe(true);

    const okIos = await new GoogleDriveSyncClient(
      makeSettings({ encryptionEnabled: true, encryptionPassword: "pw2" }),
      "V",
      { scopeKey: "", files: {}, folders: {} },
      async () => { },
      async () => { }
    ).syncVault(ios.asAdapter(), ".obsidian");
    expect(okIos.errors).toEqual([]);
    expect(ios.readText("Key.md")).toBe("Rotated secret");
  });

  it("initializes Git and connects remote without terminal via initializeGitRepository()", async () => {
    const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "omnisync-nogit-"));
    try {
      fs.writeFileSync(path.join(tmpVault, "Hello.md"), "# Zero-CLI Git\n");
      const msg = await initializeGitRepository(
        tmpVault,
        "https://github.com/example/vault-backup.git"
      );
      expect(msg).toContain("connected to remote");
      expect(fs.existsSync(path.join(tmpVault, ".git"))).toBe(true);
      expect(fs.existsSync(path.join(tmpVault, ".gitignore"))).toBe(true);

      const res = await runGitBackup(tmpVault, makeSettings({ gitAutoPush: false }));
      expect(res.committed).toBe(true);
    } finally {
      fs.rmSync(tmpVault, { recursive: true, force: true });
    }
  });

  it("decrypts both V1 and V2 E2EE backups offline via standalone scripts/decrypt-backup.mjs", async () => {
    const tmpEnc = fs.mkdtempSync(path.join(os.tmpdir(), "omnisync-enc-"));
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "omnisync-out-"));
    try {
      const pw = "recovery-passphrase-2026";
      fs.mkdirSync(path.join(tmpEnc, "Sub"), { recursive: true });
      const v1Cipher = await encryptBuffer(new TextEncoder().encode("V1 Note").buffer, pw);
      const v2Cipher = await encryptBuffer(
        new TextEncoder().encode("V2 Note").buffer,
        pw,
        "Sub/NoteV2.md"
      );
      fs.writeFileSync(path.join(tmpEnc, "NoteV1.md"), new Uint8Array(v1Cipher));
      fs.writeFileSync(path.join(tmpEnc, "Sub", "NoteV2.md"), new Uint8Array(v2Cipher));

      const scriptPath = path.resolve(__dirname, "../scripts/decrypt-backup.mjs");
      execFileSync("node", [scriptPath, tmpEnc, tmpOut, pw]);

      expect(fs.readFileSync(path.join(tmpOut, "NoteV1.md"), "utf8")).toBe("V1 Note");
      expect(fs.readFileSync(path.join(tmpOut, "Sub", "NoteV2.md"), "utf8")).toBe("V2 Note");
    } finally {
      fs.rmSync(tmpEnc, { recursive: true, force: true });
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("propagates deletion from iPhone to Windows, Android, and Mac without ever reverting back to iPhone", async () => {
    const devices = [
      { name: "Windows", vault: new SimpleAdapter(), idx: { scopeKey: "", files: {}, folders: {} } as SyncIndexData },
      { name: "iPhone", vault: new SimpleAdapter(), idx: { scopeKey: "", files: {}, folders: {} } as SyncIndexData },
      { name: "Android", vault: new SimpleAdapter(), idx: { scopeKey: "", files: {}, folders: {} } as SyncIndexData },
      { name: "Mac", vault: new SimpleAdapter(), idx: { scopeKey: "", files: {}, folders: {} } as SyncIndexData },
    ];
    const syncDev = (d: (typeof devices)[number]) =>
      new GoogleDriveSyncClient(
        makeSettings({ encryptionEnabled: true, encryptionPassword: "pw-4-dev" }),
        "V4",
        d.idx,
        async () => { },
        async (snap) => {
          d.idx = snap;
        }
      ).syncVault(d.vault.asAdapter(), ".obsidian");

    // Day 1: Windows creates Plan.md and all 4 devices sync it
    devices[0].vault.writeText("Plan.md", "Original plan");
    for (const d of devices) await syncDev(d);
    for (const d of devices) expect(d.vault.readText("Plan.md")).toBe("Original plan");

    // Day 2: iPhone deletes Plan.md and syncs
    await devices[1].vault.asAdapter().remove("Plan.md");
    const iosDel = await syncDev(devices[1]);
    expect(iosDel.deletedRemote).toBe(1);

    // Windows, Android, and Mac auto-sync -> ALL trash Plan.md locally, 0 re-uploads!
    for (const idx of [0, 2, 3]) {
      const r = await syncDev(devices[idx]);
      expect(r.uploaded).toBe(0);
      expect(r.deletedLocal).toBe(1);
      expect(devices[idx].vault.readText("Plan.md")).toBeUndefined();
    }

    // iPhone syncs again -> Plan.md does NOT revert back!
    const iosCheck = await syncDev(devices[1]);
    expect(iosCheck.downloaded).toBe(0);
    expect(devices[1].vault.readText("Plan.md")).toBeUndefined();
  });

  it("preserves offline edits on Android even if iPhone deleted the note remotely (delete-vs-edit safety)", async () => {
    const win = new SimpleAdapter();
    const ios = new SimpleAdapter();
    const android = new SimpleAdapter();
    let winIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
    let iosIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
    let andIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };

    const syncOne = async (v: SimpleAdapter, idx: SyncIndexData, setIdx: (s: SyncIndexData) => void) =>
      new GoogleDriveSyncClient(makeSettings(), "V", idx, async () => { }, async (s) => setIdx(s)).syncVault(
        v.asAdapter(),
        ".obsidian"
      );

    win.writeText("Draft.md", "v1");
    await syncOne(win, winIdx, (s) => (winIdx = s));
    await syncOne(ios, iosIdx, (s) => (iosIdx = s));
    await syncOne(android, andIdx, (s) => (andIdx = s));

    // iPhone deletes Draft.md and syncs; meanwhile Android edits Draft.md offline
    await ios.asAdapter().remove("Draft.md");
    await syncOne(ios, iosIdx, (s) => (iosIdx = s));

    android.writeText("Draft.md", "v2 important offline edit on Android");
    const andRes = await syncOne(android, andIdx, (s) => (andIdx = s));
    expect(andRes.uploaded).toBe(1);

    // iPhone syncs and receives Android's preserved edit
    await syncOne(ios, iosIdx, (s) => (iosIdx = s));
    expect(ios.readText("Draft.md")).toBe("v2 important offline edit on Android");
  });

  it("handles full file rename (A.md -> B.md) across Windows, iPhone, and Mac cleanly", async () => {
    const win = new SimpleAdapter();
    const ios = new SimpleAdapter();
    let winIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
    let iosIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };

    const syncOne = async (v: SimpleAdapter, idx: SyncIndexData, setIdx: (s: SyncIndexData) => void) =>
      new GoogleDriveSyncClient(makeSettings(), "V", idx, async () => { }, async (s) => setIdx(s)).syncVault(
        v.asAdapter(),
        ".obsidian"
      );

    win.writeText("OldName.md", "Content");
    await syncOne(win, winIdx, (s) => (winIdx = s));
    await syncOne(ios, iosIdx, (s) => (iosIdx = s));

    await win.asAdapter().remove("OldName.md");
    win.writeText("NewName.md", "Content updated");
    await syncOne(win, winIdx, (s) => (winIdx = s));

    const iosRes = await syncOne(ios, iosIdx, (s) => (iosIdx = s));
    expect(iosRes.deletedLocal).toBe(1);
    expect(iosRes.downloaded).toBe(1);
    expect(ios.readText("OldName.md")).toBeUndefined();
    expect(ios.readText("NewName.md")).toBe("Content updated");
  });

  it("converges sequential 4-device ping-pong edits on the same E2EE note with 0 conflicts", async () => {
    const devs = ["Win", "iOS", "Android", "Mac"].map(() => ({
      v: new SimpleAdapter(),
      idx: { scopeKey: "", files: {}, folders: {} } as SyncIndexData,
    }));
    const syncD = (d: (typeof devs)[number]) =>
      new GoogleDriveSyncClient(
        makeSettings({ encryptionEnabled: true, encryptionPassword: "ping-pong-key" }),
        "PingPong",
        d.idx,
        async () => { },
        async (s) => {
          d.idx = s;
        }
      ).syncVault(d.v.asAdapter(), ".obsidian");

    devs[0].v.writeText("Shared.md", "Step 0");
    for (const d of devs) await syncD(d);

    for (let round = 1; round <= 3; round++) {
      const editor = devs[round % devs.length];
      editor.v.writeText("Shared.md", `Step ${round}`);
      const up = await syncD(editor);
      expect(up.conflicts).toBe(0);
      for (const d of devs) {
        if (d !== editor) {
          const r = await syncD(d);
          expect(r.conflicts).toBe(0);
        }
        expect(d.v.readText("Shared.md")).toBe(`Step ${round}`);
      }
    }
  });

  it("encrypts and decrypts PIN-protected OMNISYNC2 setup bundles and rejects wrong PINs", async () => {
    const bundle = {
      v: 1 as const,
      cid: "client-id.apps.googleusercontent.com",
      cs: "GOCSPX-secret",
      rt: "1//refresh-token",
      root: "OmniSync-Obsidian",
      e2ee: true,
    };

    const plainCode = await encodeTransferBundle(bundle);
    expect(plainCode.startsWith("OMNISYNC1:")).toBe(true);
    expect(isPinProtectedBundle(plainCode)).toBe(false);
    expect(await decodeTransferBundle(plainCode)).toEqual(bundle);

    const pinCode = await encodeTransferBundle(bundle, "4920");
    expect(pinCode.startsWith("OMNISYNC2:")).toBe(true);
    expect(isPinProtectedBundle(pinCode)).toBe(true);
    await expect(decodeTransferBundle(pinCode, "")).rejects.toThrow(/PIN-protected/i);
    await expect(decodeTransferBundle(pinCode, "0000")).rejects.toThrow(/wrong encryption password/i);
    expect(await decodeTransferBundle(pinCode, "4920")).toEqual(bundle);
  });

  it("respects custom excludedPaths folder and glob patterns during sync", async () => {
    const cfg = {
      syncPlugins: true,
      syncThemes: true,
      syncSnippets: true,
      syncAppSettings: true,
      excludedPaths: ["Videos/", "*.mp4", "Archive/**", ".obsidian/plugins/heavy-plugin"],
    };

    expect(shouldSyncPath("Notes/Today.md", ".obsidian", cfg)).toBe(true);
    expect(shouldSyncPath("Videos/clip.mov", ".obsidian", cfg)).toBe(false);
    expect(shouldSyncPath("Media/demo.mp4", ".obsidian", cfg)).toBe(false);
    expect(shouldSyncPath("Archive/2025/old.md", ".obsidian", cfg)).toBe(false);
    expect(shouldSyncPath(".obsidian/plugins/heavy-plugin/main.js", ".obsidian", cfg)).toBe(false);
    expect(shouldSyncPath(".obsidian/plugins/tasks/main.js", ".obsidian", cfg)).toBe(true);
  });

  it("previews pending sync changes via dryRun without mutating local files, Drive, or syncIndex", async () => {
    const win = new SimpleAdapter();
    win.writeText("LocalNew.md", "new note");
    const idx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
    let savedIndexCount = 0;

    const client = new GoogleDriveSyncClient(
      makeSettings(),
      "PreviewVault",
      idx,
      async () => { },
      async () => {
        savedIndexCount++;
      }
    );

    const preview = await client.syncVault(win.asAdapter(), ".obsidian", { dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.uploaded).toBe(1);
    expect(preview.actions).toEqual([{ action: "upload", path: "LocalNew.md" }]);
    // Dry run must NOT upload to Drive or mutate syncIndex
    expect([...drive.files.values()].filter((f) => f.name === "LocalNew.md").length).toBe(0);
    expect(savedIndexCount).toBe(0);
    expect(Object.keys(idx.files).length).toBe(0);
  });

  it("reports conflictPaths and actions cleanly on concurrent keep-both edits", async () => {
    const win = new SimpleAdapter();
    const ios = new SimpleAdapter();
    let winIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
    let iosIdx: SyncIndexData = { scopeKey: "", files: {}, folders: {} };

    const syncWin = () =>
      new GoogleDriveSyncClient(
        makeSettings(),
        "C",
        winIdx,
        async () => { },
        async (s) => {
          winIdx = s;
        }
      ).syncVault(win.asAdapter(), ".obsidian");
    const syncIos = () =>
      new GoogleDriveSyncClient(
        makeSettings(),
        "C",
        iosIdx,
        async () => { },
        async (s) => {
          iosIdx = s;
        }
      ).syncVault(ios.asAdapter(), ".obsidian");

    win.writeText("Meet.md", "base");
    await syncWin();
    await syncIos();

    win.writeText("Meet.md", "win-edit");
    await syncWin();
    ios.writeText("Meet.md", "ios-edit");
    const res = await syncIos();

    expect(res.conflicts).toBe(1);
    expect(res.conflictPaths.length).toBe(1);
    expect(res.conflictPaths[0]).toContain("Meet (conflict ");
    expect(res.actions.some((a) => a.action === "conflict" && a.path === "Meet.md")).toBe(true);
  });

  it("redacts secrets and builds safe diagnostic reports with actionable error hints", () => {
    const leaked =
      "OAuth error GOCSPX-abc123 ya29.tok_xyz 1//ref_tok OMNISYNC2:abcdef Bearer secret99 123456-abc.apps.googleusercontent.com client_secret=xyz refresh_token=r123 access_token=a123";
    const redacted = redactSecrets(leaked);
    expect(redacted).not.toContain("GOCSPX-abc123");
    expect(redacted).not.toContain("ya29.tok_xyz");
    expect(redacted).not.toContain("1//ref_tok");
    expect(redacted).not.toContain("OMNISYNC2:abcdef");
    expect(redacted).not.toContain("secret99");
    expect(redacted).not.toContain("123456-abc.apps.googleusercontent.com");
    expect(redacted).not.toContain("client_secret=xyz");
    expect(redacted).not.toContain("refresh_token=r123");
    expect(redacted).not.toContain("access_token=a123");

    expect(getActionableErrorHint("invalid_grant: Token has been expired")).toMatch(
      /In production/i
    );
    expect(getActionableErrorHint("accessNotConfigured: Drive API disabled")).toMatch(
      /Google Drive API/i
    );
    expect(getActionableErrorHint("decrypt failed: OperationError")).toMatch(/E2EE/i);
    expect(getActionableErrorHint("some unknown error")).toBeNull();
    expect(formatErrorWithHint("invalid_grant")).toContain("Fix:");

    const report = buildDiagnosticReport({
      pluginVersion: "1.0.11",
      platform: "Windows",
      lastStatusText: "Sync error Bearer secret99",
      settings: makeSettings({
        googleRefreshToken: "1//super-secret-refresh",
        encryptionEnabled: true,
        lastSyncTime: 1700000000000,
      }),
      syncHistory: [
        {
          timestamp: 1700000000000,
          uploaded: 0,
          downloaded: 0,
          deletedLocal: 0,
          deletedRemote: 0,
          conflicts: 0,
          errors: ["Failed with GOCSPX-mysecret"],
          conflictPaths: [],
          actions: [],
        },
      ],
    });

    expect(report).toContain("Plugin version: 1.0.11");
    expect(report).toContain("Google Drive connected: Yes");
    expect(report).toContain("E2EE enabled: Yes");
    expect(report).not.toContain("super-secret-refresh");
    expect(report).not.toContain("GOCSPX-mysecret");
    expect(report).not.toContain("secret99");
  });

  it("never syncs OmniSync's own plugin folder (prevents self-overwrite or deletion on update)", () => {
    const cfg = {
      syncPlugins: true,
      syncThemes: true,
      syncSnippets: true,
      syncAppSettings: true,
    };

    // OmniSync under current ID, legacy ID, and custom folder name must all be skipped
    for (const file of ["manifest.json", "main.js", "styles.css", "data.json", "sync-index.json"]) {
      expect(shouldSyncPath(`.obsidian/plugins/omni-gitdrive-sync/${file}`, ".obsidian", cfg, "omni-gitdrive-sync")).toBe(false);
      expect(shouldSyncPath(`.obsidian/plugins/omnisync/${file}`, ".obsidian", cfg, "omni-gitdrive-sync")).toBe(false);
      expect(shouldSyncPath(`.obsidian-mobile/plugins/omnisync-custom/${file}`, ".obsidian-mobile", cfg, "omnisync-custom")).toBe(false);
    }

    // Other plugins must continue to sync normally
    expect(shouldSyncPath(".obsidian/plugins/tasks/manifest.json", ".obsidian", cfg, "omni-gitdrive-sync")).toBe(true);
    expect(shouldSyncPath(".obsidian/plugins/tasks/main.js", ".obsidian", cfg, "omni-gitdrive-sync")).toBe(true);
    expect(shouldSyncPath(".obsidian/plugins/tasks/data.json", ".obsidian", cfg, "omni-gitdrive-sync")).toBe(true);
  });

  it("validates Google OAuth credentials and toggles excluded plugins safely", () => {
    expect(validateGoogleClientId("").valid).toBe(false);
    expect(validateGoogleClientId("not-a-valid-id").valid).toBe(false);
    expect(validateGoogleClientId("123 bad.apps.googleusercontent.com").valid).toBe(false);
    expect(validateGoogleClientId("123-abc.apps.googleusercontent.com").valid).toBe(true);

    expect(validateGoogleClientSecret("").valid).toBe(true);
    expect(validateGoogleClientSecret("").message).toMatch(/blank/i);
    expect(validateGoogleClientSecret("GOCSPX-abc 123").valid).toBe(false);
    expect(validateGoogleClientSecret("legacy-secret").valid).toBe(true);
    expect(validateGoogleClientSecret("legacy-secret").message).toMatch(/GOCSPX-/);
    expect(validateGoogleClientSecret("GOCSPX-validSecret").message).toBeUndefined();

    const base = ["Videos/", "*.mp4"];
    const added = toggleExcludedPluginPath(base, "heavy-plugin", true);
    expect(added).toEqual(["Videos/", "*.mp4", ".obsidian/plugins/heavy-plugin"]);
    // Re-adding must not duplicate
    expect(toggleExcludedPluginPath(added, "heavy-plugin", true)).toEqual(added);
    // Removing preserves other entries untouched
    expect(toggleExcludedPluginPath(added, "heavy-plugin", false)).toEqual(["Videos/", "*.mp4"]);

    // Handles Windows backslashes, leading ./, and trailing slashes cleanly without duplicating
    const winPaths = [".obsidian\\plugins\\heavy-plugin\\"];
    expect(isPluginExcluded(winPaths, "heavy-plugin")).toBe(true);
    expect(isPluginExcluded(["./.obsidian/plugins/heavy-plugin"], "heavy-plugin")).toBe(true);
    expect(toggleExcludedPluginPath(winPaths, "heavy-plugin", true)).toEqual([
      ".obsidian/plugins/heavy-plugin",
    ]);
    expect(toggleExcludedPluginPath(winPaths, "heavy-plugin", false)).toEqual([]);
    expect(toggleExcludedPluginPath(["./.obsidian/plugins/heavy-plugin"], "heavy-plugin", false)).toEqual([]);
  });
});
