export interface SyncFileRecord {
  path: string;
  remoteId: string;
  localMtime: number;
  remoteMtime: number;
  size: number;
  sha256: string;
  /** "plain" or 16-char hex fingerprint of the E2EE key used to upload this remote file */
  encKeyId?: string;
}

export interface SyncIndexData {
  scopeKey: string;
  /** Remote Drive folder ID of the synced vault root (detects account/root changes even under same Client ID) */
  rootFolderId?: string;
  /** True only after initial vault bootstrap finishes without skipping/clobbering config files */
  bootstrapped?: boolean;
  /** Google Drive Changes API startPageToken for fast incremental background sync */
  driveChangesPageToken?: string;
  /** Timestamp of the last full Drive tree walk (periodic fallback safety check) */
  lastFullScanTime?: number;
  files: Record<string, SyncFileRecord>;
  folders: Record<string, string>; // canonical folder path -> remote folder ID
}

export interface OmniSyncSettings {
  // Google Drive OAuth2 (user's own Google Cloud OAuth credentials)
  googleClientId: string;
  googleClientSecret: string;
  googleAccessToken: string;
  googleRefreshToken: string;
  googleTokenExpiresAt: number;
  remoteRootFolderName: string;

  // Sync behavior
  syncEnabled: boolean;
  syncIntervalMinutes: number;
  syncOnStartup: boolean;
  syncOnEditDelaySeconds: number;
  useIncrementalDriveSync: boolean;
  conflictStrategy: "newest-wins" | "keep-both";
  maxFileSizeMB: number;
  maxDeletionsPerSync: number;
  syncEmptyFolders: boolean;
  excludedPaths: string[];

  // .obsidian config sync toggles
  syncPlugins: boolean;
  syncThemes: boolean;
  syncSnippets: boolean;
  syncAppSettings: boolean;

  // E2EE
  encryptionEnabled: boolean;
  encryptionPassword: string;

  // Desktop Git Backup
  gitBackupEnabled: boolean;
  gitRemoteUrl: string;
  gitAutoCommitIntervalMinutes: number;
  gitAutoPush: boolean;
  gitCommitMessageTemplate: string;

  // Metadata
  lastSyncTime: number;
  /** Persisted across iOS background restarts during Safari + 2FA app-switching */
  pendingPkceVerifier?: string;
  /** Paired S256 challenge for pendingPkceVerifier */
  pendingPkceChallenge?: string;
  /** Legacy v0 sync index field; migrated to sync-index.json on load */
  syncIndex?: Record<string, SyncFileRecord>;
}

export const DEFAULT_SETTINGS: OmniSyncSettings = {
  googleClientId: "",
  googleClientSecret: "",
  googleAccessToken: "",
  googleRefreshToken: "",
  googleTokenExpiresAt: 0,
  remoteRootFolderName: "OmniSync-Obsidian",

  syncEnabled: false,
  syncIntervalMinutes: 5,
  syncOnStartup: true,
  syncOnEditDelaySeconds: 0,
  useIncrementalDriveSync: true,
  conflictStrategy: "keep-both",
  maxFileSizeMB: 50,
  maxDeletionsPerSync: 50,
  syncEmptyFolders: true,
  excludedPaths: [],

  syncPlugins: true,
  syncThemes: true,
  syncSnippets: true,
  syncAppSettings: true,

  encryptionEnabled: false,
  encryptionPassword: "",

  gitBackupEnabled: false,
  gitRemoteUrl: "",
  gitAutoCommitIntervalMinutes: 30,
  gitAutoPush: true,
  gitCommitMessageTemplate: "OmniSync backup: {{date}}",

  lastSyncTime: 0,
};

export interface LocalFileEntry {
  /** Canonical NFC forward-slash path (with `<configDir>/` mapped to `.obsidian/`) */
  canonicalPath: string;
  /** Exact path used on the local DataAdapter */
  localPath: string;
  mtime: number;
  size: number;
}

export interface LocalScanResult {
  files: Map<string, LocalFileEntry>;
  /** Canonical NFC empty/non-empty synced folders (excluding root) */
  folders: Set<string>;
  /** Local case-insensitive collisions or portability warnings detected during scan */
  collisions: string[];
}

export interface VaultFileOperations {
  /** Writes a local vault file, updating live open Obsidian editors when applicable */
  writeFile?: (localPath: string, data: ArrayBuffer) => Promise<void>;
  /** Moves a local vault file to trash, updating Obsidian's File Explorer cache */
  trashFile?: (localPath: string) => Promise<void>;
}

export interface SyncPreviewItem {
  action: "upload" | "download" | "delete-local" | "delete-remote" | "conflict";
  path: string;
}

export interface SyncSummary {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  skippedLargeFiles: number;
  configUpdated: boolean;
  conflictPaths: string[];
  actions: SyncPreviewItem[];
  errors: string[];
  dryRun?: boolean;
  incrementalUsed?: boolean;
}

export interface SyncLogEntry {
  timestamp: number;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  errors: string[];
  conflictPaths: string[];
  actions: SyncPreviewItem[];
  incrementalUsed?: boolean;
}
