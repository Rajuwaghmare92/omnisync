import type { OmniSyncSettings, SyncLogEntry } from "./types";

export interface DiagnosticReportInput {
  pluginVersion: string;
  platform: string;
  appVersion?: string;
  lastStatusText: string;
  settings: Pick<
    OmniSyncSettings,
    | "googleRefreshToken"
    | "syncEnabled"
    | "encryptionEnabled"
    | "syncIntervalMinutes"
    | "syncOnEditDelaySeconds"
    | "syncPlugins"
    | "syncThemes"
    | "syncSnippets"
    | "syncAppSettings"
    | "gitBackupEnabled"
    | "gitAutoPush"
    | "maxFileSizeMB"
    | "lastSyncTime"
  >;
  syncHistory: SyncLogEntry[];
}

export function redactSecrets(text: string): string {
  return text
    .replace(/GOCSPX-[A-Za-z0-9_-]+/g, "GOCSPX-[REDACTED]")
    .replace(/ya29\.[A-Za-z0-9._-]+/g, "ya29.[REDACTED]")
    .replace(/1\/\/[A-Za-z0-9._-]+/g, "1//[REDACTED]")
    .replace(/OMNISYNC[12]:[A-Za-z0-9+/=._-]+/g, "OMNISYNC:[REDACTED]")
    .replace(/\b\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com\b/g, "[CLIENT_ID_REDACTED]")
    .replace(/(client_secret|refresh_token|access_token)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

export function getActionableErrorHint(rawMessage: string): string | null {
  const msg = rawMessage.toLowerCase();

  if (
    msg.includes("invalid_grant") ||
    msg.includes("token has been expired") ||
    msg.includes("token revoked")
  ) {
    return "Reconnect Google Drive in Settings. If your Google OAuth app is in 'Testing' mode, publish it to 'In production' in Google Cloud Console so tokens don't expire every 7 days.";
  }

  if (
    msg.includes("accessnotconfigured") ||
    msg.includes("drive api has not been used") ||
    (msg.includes("google drive api") && msg.includes("disabled"))
  ) {
    return "Open Google Cloud Console -> APIs & Services -> Library, search 'Google Drive API', and click Enable.";
  }

  if (
    msg.includes("access_denied") ||
    msg.includes("verification") ||
    (msg.includes("testing") && msg.includes("blocked"))
  ) {
    return "In Google Cloud Console -> OAuth consent screen, add your Gmail under 'Test users' (or set status to 'In production').";
  }

  if (msg.includes("invalid_client") || msg.includes("unauthorized_client")) {
    return "Double-check your Google OAuth Client ID and Client Secret, and make sure the credential type is 'Desktop app'.";
  }

  if (
    msg.includes("decrypt") ||
    msg.includes("wrong password") ||
    msg.includes("operationerror") ||
    msg.includes("bad passphrase")
  ) {
    return "Verify that your E2EE encryption password matches the exact password used on your other device.";
  }

  if (msg.includes("storagequotaexceeded") || msg.includes("quota exceeded")) {
    return "Your Google Drive storage is full. Free up space (including Drive Trash) and retry sync.";
  }

  if (
    msg.includes("ratelimitexceeded") ||
    msg.includes("userratelimitexceeded") ||
    msg.includes("http 429") ||
    msg.includes("status 429")
  ) {
    return "Google Drive rate limit reached. Wait 1-2 minutes and sync again.";
  }

  if (msg.includes("enametoolong") || msg.includes("exceeds 255-byte")) {
    return "Shorten the very long file or folder name and retry sync.";
  }

  if (
    msg.includes("failed to fetch") ||
    msg.includes("enotfound") ||
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("networkerror")
  ) {
    return "Check your internet connection and retry sync.";
  }

  if (msg.includes("spawn git enoent") || msg.includes("git is not installed")) {
    return "Install Git on this computer and restart Obsidian to use Desktop Git backup.";
  }

  return null;
}

export function formatErrorWithHint(rawMessage: string): string {
  const hint = getActionableErrorHint(rawMessage);
  return hint ? `${rawMessage} — Fix: ${hint}` : rawMessage;
}

export function buildDiagnosticReport(input: DiagnosticReportInput): string {
  const { settings, syncHistory } = input;
  const recentErrors: string[] = [];
  for (const entry of syncHistory.slice(0, 10)) {
    const ts = new Date(entry.timestamp).toISOString();
    for (const err of entry.errors.slice(0, 5)) {
      recentErrors.push(`- [${ts}] ${redactSecrets(err)}`);
    }
  }

  const lines = [
    "=== Omni GitDrive Sync Diagnostic Report ===",
    `Plugin version: ${input.pluginVersion}`,
    `Platform: ${input.platform}`,
    ...(input.appVersion ? [`Obsidian version: ${input.appVersion}`] : []),
    `Last status: ${redactSecrets(input.lastStatusText)}`,
    `Last sync: ${settings.lastSyncTime ? new Date(settings.lastSyncTime).toISOString() : "Never"}`,
    `Google Drive connected: ${settings.googleRefreshToken ? "Yes" : "No"}`,
    `Auto-sync enabled: ${settings.syncEnabled ? "Yes" : "No"}`,
    `E2EE enabled: ${settings.encryptionEnabled ? "Yes" : "No"}`,
    `Sync interval (min): ${settings.syncIntervalMinutes}`,
    `Sync on edit delay (sec): ${settings.syncOnEditDelaySeconds}`,
    `Max file size (MB): ${settings.maxFileSizeMB}`,
    `Config sync: plugins=${settings.syncPlugins}, themes=${settings.syncThemes}, snippets=${settings.syncSnippets}, settings=${settings.syncAppSettings}`,
    `Git backup: enabled=${settings.gitBackupEnabled}, autoPush=${settings.gitAutoPush}`,
    `Recent sync runs logged: ${syncHistory.length}`,
    "",
    "Recent errors (redacted, no tokens or note contents):",
    ...(recentErrors.length > 0 ? recentErrors : ["- None recorded in current session."]),
  ];

  return lines.join("\n");
}

export interface CredentialValidationResult {
  valid: boolean;
  message?: string;
}

export function validateGoogleClientId(rawId: string): CredentialValidationResult {
  const id = rawId.trim();
  if (!id) {
    return { valid: false, message: "Enter your Google OAuth Client ID first." };
  }
  if (/\s/.test(id)) {
    return {
      valid: false,
      message: "Google OAuth Client ID must not contain spaces.",
    };
  }
  if (!id.toLowerCase().endsWith(".apps.googleusercontent.com")) {
    return {
      valid: false,
      message:
        "Client ID should end with .apps.googleusercontent.com (from Google Cloud Console -> Credentials -> OAuth 2.0 Desktop app).",
    };
  }
  return { valid: true };
}

export function validateGoogleClientSecret(rawSecret: string): CredentialValidationResult {
  const secret = rawSecret.trim();
  if (!secret) {
    return {
      valid: true,
      message:
        "Client Secret is blank. Most Google Desktop app OAuth clients require a Client Secret (GOCSPX-...).",
    };
  }
  if (/\s/.test(secret)) {
    return {
      valid: false,
      message: "Google OAuth Client Secret must not contain spaces.",
    };
  }
  if (!secret.startsWith("GOCSPX-")) {
    return {
      valid: true,
      message:
        "Unusual Client Secret format — most Google Cloud Desktop app secrets start with GOCSPX-.",
    };
  }
  return { valid: true };
}

function normalizeExcludedEntry(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

export function isPluginExcluded(
  excludedPaths: string[] | undefined,
  pluginFolder: string
): boolean {
  const cleanFolder = normalizeExcludedEntry(pluginFolder).split("/").pop() ?? "";
  if (!cleanFolder) return false;
  const canonicalEntry = `.obsidian/plugins/${cleanFolder}`;
  return (excludedPaths ?? []).some(
    (p) => normalizeExcludedEntry(p) === canonicalEntry
  );
}

export function toggleExcludedPluginPath(
  excludedPaths: string[] | undefined,
  pluginFolder: string,
  exclude: boolean
): string[] {
  const cleanFolder = normalizeExcludedEntry(pluginFolder).split("/").pop() ?? "";
  if (!cleanFolder) return [...(excludedPaths ?? [])];
  const canonicalEntry = `.obsidian/plugins/${cleanFolder}`;
  const current = (excludedPaths ?? []).map((p) => p.trim()).filter(Boolean);
  const filtered = current.filter(
    (p) => normalizeExcludedEntry(p) !== canonicalEntry
  );
  if (exclude) {
    filtered.push(canonicalEntry);
  }
  return filtered;
}
