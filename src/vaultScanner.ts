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
// eslint-disable-next-line no-control-regex -- Reject ASCII control characters 0x00-0x1F across all OSes
const ILLEGAL_CROSS_OS_CHARS = /[\x00-\x1f\x7f<>:"\\|?*\u202a-\u202e\u2066-\u2069]/;
const MAX_SEGMENT_UTF8_BYTES = 255;
const UTF8_ENCODER = new TextEncoder();

export function hasUnsafeRemoteName(rawName: string): string | null {
  if (!rawName || rawName === "." || rawName === "..") {
    return `Invalid item name "${rawName}"`;
  }
  if (rawName.includes("/") || rawName.includes("\\")) {
    return `Remote name contains path separator (/ or \\): "${rawName}"`;
  }
  if (ILLEGAL_CROSS_OS_CHARS.test(rawName)) {
    return `Contains cross-platform reserved character in "${rawName}"`;
  }
  if (rawName.endsWith(" ") || rawName.endsWith(".")) {
    return `Name "${rawName}" ends with a trailing space or period`;
  }
  if (WINDOWS_RESERVED_BASENAMES.test(rawName)) {
    return `Name "${rawName}" is a reserved Windows device name`;
  }
  if (UTF8_ENCODER.encode(rawName).byteLength > MAX_SEGMENT_UTF8_BYTES) {
    return `Name "${rawName}" exceeds ${MAX_SEGMENT_UTF8_BYTES}-byte OS limit`;
  }
  return null;
}

export type ConfigSyncToggles = Pick<
  OmniSyncSettings,
  "syncPlugins" | "syncThemes" | "syncSnippets" | "syncAppSettings"
> & {
  excludedPaths?: string[];
};

function matchesExcludePattern(canonicalPath: string, rawPattern: string): boolean {
  const pattern = normalizePathNFC(rawPattern);
  if (!pattern) return false;

  // Plain folder or exact path (no wildcards): match exact or anything under folder/
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return canonicalPath === pattern || canonicalPath.startsWith(`${pattern}/`);
  }

  // Convert glob pattern (`**`, `*`, `?`) into a safe anchored RegExp.
  // Patterns without `/` match at any folder depth (just like `.gitignore` `*.mp4`).
  let regexStr = pattern.includes("/") ? "^" : "^(?:.*/)?";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexStr += "(?:/.*)?$";

  try {
    return new RegExp(regexStr).test(canonicalPath);
  } catch {
    return false;
  }
}

export function isPathExcluded(canonicalPath: string, excludedPaths?: string[]): boolean {
  if (!excludedPaths || excludedPaths.length === 0) return false;
  for (const raw of excludedPaths) {
    if (matchesExcludePattern(canonicalPath, raw)) return true;
  }
  return false;
}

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
      return `Contains cross-platform reserved character (< > : " \\ | ? * or control char) in "${seg}"`;
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      return `Segment "${seg}" ends with a trailing space or period (unsupported on Windows/Android)`;
    }
    if (WINDOWS_RESERVED_BASENAMES.test(seg)) {
      return `Segment "${seg}" is a reserved Windows device name`;
    }
    if (UTF8_ENCODER.encode(seg).byteLength > MAX_SEGMENT_UTF8_BYTES) {
      return `Segment "${seg}" exceeds ${MAX_SEGMENT_UTF8_BYTES}-byte filename limit`;
    }
  }
  return null;
}

function truncateUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let out = "";
  let used = 0;
  for (const ch of text) {
    const len = UTF8_ENCODER.encode(ch).byteLength;
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out.replace(/[ .]+$/, "") || "file";
}

/**
 * Builds a cross-platform safe conflict path that preserves file extensions (`.md`, `.canvas`, etc.)
 * and caps the resulting filename within 255 UTF-8 bytes so OS `ENAMETOOLONG` never occurs.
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
  const tag = ` (conflict ${suffix})`;

  const formatLeaf = (fileName: string): string => {
    const dotIdx = fileName.lastIndexOf(".");
    const baseName = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
    const ext = dotIdx > 0 ? fileName.slice(dotIdx) : "";
    const overhead = UTF8_ENCODER.encode(tag + ext).byteLength;
    const maxBaseBytes = Math.max(8, MAX_SEGMENT_UTF8_BYTES - overhead);
    const safeBase =
      UTF8_ENCODER.encode(baseName).byteLength > maxBaseBytes
        ? truncateUtf8ByCodePoints(baseName, maxBaseBytes)
        : baseName;
    return `${safeBase}${tag}${ext}`;
  };

  // Any .obsidian/* conflict backup goes inside .obsidian/omnisync-backups/ so plugins/snippets/settings never pollute
  if (canonicalPath.startsWith(`${CANONICAL_CONFIG_DIR}/`)) {
    const sub = canonicalPath.slice(CANONICAL_CONFIG_DIR.length + 1);
    const lastSlash = sub.lastIndexOf("/");
    const subDir = lastSlash >= 0 ? sub.slice(0, lastSlash + 1) : "";
    const subFile = lastSlash >= 0 ? sub.slice(lastSlash + 1) : sub;
    return `${CANONICAL_CONFIG_DIR}/omnisync-backups/${subDir}${formatLeaf(subFile)}`;
  }

  const lastSlash = canonicalPath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? canonicalPath.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? canonicalPath.slice(lastSlash + 1) : canonicalPath;
  return `${dir}${formatLeaf(fileName)}`;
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

  if (isPathExcluded(canonical, settings.excludedPaths)) return false;

  const segments = canonical.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || IGNORED_SEGMENTS.has(seg)) return false;
  }

  const cfgPrefix = `${CANONICAL_CONFIG_DIR}/`;
  if (canonical === CANONICAL_CONFIG_DIR) return false;

  if (canonical.startsWith(cfgPrefix)) {
    const sub = canonical.slice(cfgPrefix.length);
    const cleanOwnFolder = normalizePathNFC(ownPluginFolder).split("/").pop() || "omnisync";

    // Never sync ephemeral workspace layouts, caches, backups, or OmniSync's own plugin folder
    // (excluding manifest.json/main.js/styles.css prevents Drive sync from overwriting, downgrading,
    // or deleting OmniSync itself during or after an Obsidian plugin update)
    if (
      sub === "workspace.json" ||
      sub === "workspace-mobile.json" ||
      sub.startsWith("cache/") ||
      sub.startsWith("omnisync-backups/") ||
      sub === "plugins/omnisync" ||
      sub.startsWith("plugins/omnisync/") ||
      sub === "plugins/omni-gitdrive-sync" ||
      sub.startsWith("plugins/omni-gitdrive-sync/") ||
      sub === `plugins/${cleanOwnFolder}` ||
      sub.startsWith(`plugins/${cleanOwnFolder}/`)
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

  // Reject any hidden dot-folder or dot-file outside .obsidian (e.g., .vscode, .env, Notes/.hidden)
  for (const seg of segments) {
    if (seg.startsWith(".")) return false;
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
  if (isPathExcluded(canonical, settings.excludedPaths)) return false;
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
      if (leafSegment.includes("\\")) {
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
