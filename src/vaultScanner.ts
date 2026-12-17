import type { DataAdapter } from "obsidian";
import type { LocalFileEntry, LocalScanResult, OmniSyncSettings } from "./types";

export const CANONICAL_CONFIG_DIR = ".obsidian";

const IGNORED_SEGMENTS = new Set([
  ".git",
  ".trash",
  "node_modules",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

const WINDOWS_RESERVED_BASENAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// eslint-disable-next-line no-control-regex
const ILLEGAL_CROSS_OS_CHARS = /[\x00-\x1f<>:"|?*]/;

export type ConfigSyncToggles = Pick<
  OmniSyncSettings,
  "syncPlugins" | "syncThemes" | "syncSnippets" | "syncAppSettings"
>;

/**
 * Normalizes slashes, trims leading/trailing slashes, and converts Unicode to canonical NFC
 * so macOS/iOS (NFD) and Windows/Linux/Android (NFC) always agree on path keys.
 */
export function normalizePathNFC(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .normalize("NFC");
}

/**
 * Maps a local vault path (which might use an overridden configDir like `.obsidian-mobile`)
 * into a canonical sync path where the config directory is always `.obsidian`.
 */
export function toCanonicalPath(localPath: string, configDir: string): string {
  const norm = normalizePathNFC(localPath);
  const cfg = normalizePathNFC(configDir) || CANONICAL_CONFIG_DIR;
  if (cfg !== CANONICAL_CONFIG_DIR) {
    if (norm === cfg) return CANONICAL_CONFIG_DIR;
    if (norm.startsWith(cfg + "/")) {
      return CANONICAL_CONFIG_DIR + norm.slice(cfg.length);
    }
  }
  return norm;
}

/**
 * Maps a canonical sync path (where config is `.obsidian/...`) to the device's actual `configDir`.
 */
export function toLocalPath(canonicalPath: string, configDir: string): string {
  const norm = normalizePathNFC(canonicalPath);
  const cfg = normalizePathNFC(configDir) || CANONICAL_CONFIG_DIR;
  if (cfg !== CANONICAL_CONFIG_DIR) {
    if (norm === CANONICAL_CONFIG_DIR) return cfg;
    if (norm.startsWith(CANONICAL_CONFIG_DIR + "/")) {
      return cfg + norm.slice(CANONICAL_CONFIG_DIR.length);
    }
  }
  return norm;
}

/**
 * Validates that a relative path is portable across Windows, macOS, Linux, iOS, and Android.
 * Returns `null` if valid, or a descriptive error reason if non-portable.
 */
export function validatePortablePath(canonicalPath: string): string | null {
  if (!canonicalPath) return "Empty path";
  const segments = canonicalPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return `Invalid path segment "${seg}"`;
    }
    if (ILLEGAL_CROSS_OS_CHARS.test(seg)) {
      return `Contains cross-platform reserved character (< > : " | ? * or control char) in "${seg}"`;
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      return `Segment "${seg}" ends with a trailing space or period (unsupported on Windows/Android)`;
    }
    if (WINDOWS_RESERVED_BASENAMES.test(seg)) {
      return `Segment "${seg}" is a reserved Windows device name`;
    }
  }
  return null;
}

/**
 * Builds a cross-platform safe conflict path that preserves file extensions (`.md`, `.canvas`, etc.)
 * so conflicted notes remain visible in Obsidian's File Explorer on Desktop and Mobile.
 */
export function buildConflictPath(
  canonicalPath: string,
  timestampMs = Date.now(),
  collisionCounter = 0
): string {
  const iso = new Date(timestampMs).toISOString();
  const baseStamp = iso.replace("T", " ").replace(/:/g, "-").slice(0, 19);
  const ms = iso.slice(20, 23);
  const suffix =
    collisionCounter > 0 ? `${baseStamp}-${ms}-${collisionCounter}` : `${baseStamp}-${ms}`;

  // Top-level .obsidian/*.json conflict backups go to .obsidian/omnisync-backups/ to avoid polluting config
  if (
    canonicalPath.startsWith(`${CANONICAL_CONFIG_DIR}/`) &&
    !canonicalPath.slice(CANONICAL_CONFIG_DIR.length + 1).includes("/")
  ) {
    const base = canonicalPath.slice(CANONICAL_CONFIG_DIR.length + 1);
    const dot = base.lastIndexOf(".");
    const name = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    return `${CANONICAL_CONFIG_DIR}/omnisync-backups/${name} (conflict ${suffix})${ext}`;
  }

  const lastSlash = canonicalPath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? canonicalPath.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? canonicalPath.slice(lastSlash + 1) : canonicalPath;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx > 0) {
    return `${dir}${fileName.slice(0, dotIdx)} (conflict ${suffix})${fileName.slice(dotIdx)}`;
  }
  return `${dir}${fileName} (conflict ${suffix})`;
}

/**
 * Determines whether a vault-relative path (local or canonical) should be included in cloud sync.
 */
export function shouldSyncPath(
  relPath: string,
  configDir: string,
  settings: ConfigSyncToggles,
  ownPluginFolder = "omnisync"
): boolean {
  const canonical = toCanonicalPath(relPath, configDir);
  if (!canonical) return false;

  const segments = canonical.split("/");
  for (const seg of segments) {
    if (IGNORED_SEGMENTS.has(seg)) return false;
  }

  const cfgPrefix = `${CANONICAL_CONFIG_DIR}/`;
  if (canonical === CANONICAL_CONFIG_DIR) return false;

  if (canonical.startsWith(cfgPrefix)) {
    const sub = canonical.slice(cfgPrefix.length);
    const cleanOwnFolder = normalizePathNFC(ownPluginFolder).split("/").pop() || "omnisync";

    // Never sync ephemeral workspace layouts, caches, backups, or OmniSync's own credentials/index
    if (
      sub === "workspace.json" ||
      sub === "workspace-mobile.json" ||
      sub.startsWith("cache/") ||
      sub.startsWith("omnisync-backups/") ||
      sub === "plugins/omnisync/data.json" ||
      sub === "plugins/omnisync/sync-index.json" ||
      sub === `plugins/${cleanOwnFolder}/data.json` ||
      sub === `plugins/${cleanOwnFolder}/sync-index.json`
    ) {
      return false;
    }

    if (sub.startsWith("plugins/")) {
      return settings.syncPlugins;
    }
    if (sub.startsWith("themes/")) {
      return settings.syncThemes;
    }
    if (sub.startsWith("snippets/")) {
      return settings.syncSnippets;
    }
    // Top-level .obsidian/*.json files (app.json, appearance.json, hotkeys.json, community-plugins.json, etc.)
    if (!sub.includes("/") && sub.endsWith(".json")) {
      return settings.syncAppSettings;
    }
    return false;
  }

  // Reject any other hidden dot-folder or dot-file at vault root (e.g., .vscode, .obsidian-other, .gitignore)
  if (canonical.startsWith(".")) {
    return false;
  }

  return true;
}

export function shouldSyncFolder(
  relFolderPath: string,
  configDir: string,
  settings: OmniSyncSettings
): boolean {
  if (!settings.syncEmptyFolders) return false;
  const canonical = toCanonicalPath(relFolderPath, configDir);
  if (!canonical || canonical.startsWith(".")) return false;
  const segments = canonical.split("/");
  for (const seg of segments) {
    if (IGNORED_SEGMENTS.has(seg) || seg.startsWith(".")) return false;
  }
  return validatePortablePath(canonical) === null;
}

/**
 * Recursively scans the vault (including `configDir`) using Obsidian's DataAdapter.
 * Normalizes paths to NFC, maps `<configDir>` to canonical `.obsidian`, and detects case collisions.
 */
export async function scanLocalVault(
  adapter: DataAdapter,
  configDir: string,
  settings: OmniSyncSettings,
  ownPluginFolder = "omnisync"
): Promise<LocalScanResult> {
  const files = new Map<string, LocalFileEntry>();
  const folders = new Set<string>();
  const collisions: string[] = [];
  const seenCaseInsensitive = new Map<string, string>();
  const normConfigDir = normalizePathNFC(configDir) || CANONICAL_CONFIG_DIR;

  const walk = async (dir: string): Promise<void> => {
    const listed = await adapter.list(dir);

    for (const rawFilePath of listed.files) {
      // Detect literal backslashes inside a POSIX filename segment (illegal on Windows)
      const leafSegment = dir && rawFilePath.startsWith(dir + "/")
        ? rawFilePath.slice(dir.length + 1)
        : rawFilePath;
      if (leafSegment.includes("\\") && rawFilePath.includes("/")) {
        collisions.push(`Skipped non-portable filename with backslash: ${rawFilePath}`);
        continue;
      }

      const canonicalPath = toCanonicalPath(rawFilePath, normConfigDir);
      if (!shouldSyncPath(canonicalPath, normConfigDir, settings, ownPluginFolder)) {
        continue;
      }

      const portabilityErr = validatePortablePath(canonicalPath);
      if (portabilityErr) {
        collisions.push(`Skipped non-portable local path "${canonicalPath}": ${portabilityErr}`);
        continue;
      }

      const lower = canonicalPath.toLowerCase();
      const existingCase = seenCaseInsensitive.get(lower);
      if (existingCase && existingCase !== canonicalPath) {
        collisions.push(
          `Case-sensitivity collision between "${existingCase}" and "${canonicalPath}". Skipping "${canonicalPath}" to prevent cross-OS data loss.`
        );
        continue;
      }

      const stat = await adapter.stat(rawFilePath);
      if (stat && stat.type !== "folder") {
        seenCaseInsensitive.set(lower, canonicalPath);
        files.set(canonicalPath, {
          canonicalPath,
          localPath: rawFilePath,
          mtime: stat.mtime,
          size: stat.size,
        });
      }
    }

    for (const rawFolderPath of listed.folders) {
      const normFolder = normalizePathNFC(rawFolderPath);
      const leafName = normFolder.split("/").pop() ?? "";
      if (IGNORED_SEGMENTS.has(leafName)) {
        continue;
      }

      if (normFolder === normConfigDir) {
        if (
          settings.syncPlugins ||
          settings.syncThemes ||
          settings.syncSnippets ||
          settings.syncAppSettings
        ) {
          await walk(rawFolderPath);
        }
        continue;
      }

      if (normFolder.startsWith(".") && !normFolder.startsWith(normConfigDir + "/")) {
        continue;
      }

      const canonicalFolder = toCanonicalPath(rawFolderPath, normConfigDir);
      if (shouldSyncFolder(rawFolderPath, normConfigDir, settings)) {
        folders.add(canonicalFolder);
      }
      await walk(rawFolderPath);
    }
  };

  await walk("");
  return { files, folders, collisions };
}
