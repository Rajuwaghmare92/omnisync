import { FileSystemAdapter, Notice, Platform, Plugin, TFile } from "obsidian";
import { runGitBackup } from "./gitBackup";
import {
  buildSyncScopeKey,
  cancelActiveDesktopLoopbackOAuth,
  GoogleDriveSyncClient,
} from "./googleDrive";
import { OmniSyncSettingTab } from "./settingsTab";
import {
  DEFAULT_SETTINGS,
  type OmniSyncSettings,
  type SyncIndexData,
  type VaultFileOperations,
} from "./types";

export default class OmniSyncPlugin extends Plugin {
  settings: OmniSyncSettings = { ...DEFAULT_SETTINGS };
  syncIndexData: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
  lastStatusText = "Idle";

  private startupTimeoutId: number | null = null;
  private syncTimerId: number | null = null;
  private gitTimerId: number | null = null;
  private saveDebounceId: number | null = null;
  private pendingRestartTimers = false;
  private statusBarEl: HTMLElement | null = null;

  private isSyncing = false;
  private isBackingUp = false;
  private mutexChain: Promise<void> = Promise.resolve();
  private unloaded = false;

  async onload(): Promise<void> {
    this.unloaded = false;
    await this.loadSettings();
    await this.loadSyncIndex();

    if (Platform.isDesktopApp) {
      this.statusBarEl = this.addStatusBarItem();
      this.setStatus("Idle");
    }

    this.addRibbonIcon("refresh-cw", "Sync vault now", async () => {
      await this.triggerCloudSync(true);
    });

    this.addCommand({
      id: "cloud-sync-now",
      name: "Sync vault with Google Drive now",
      callback: async () => {
        await this.triggerCloudSync(true);
      },
    });

    if (Platform.isDesktopApp) {
      this.addCommand({
        id: "git-backup-now",
        name: "Run Git backup now",
        callback: async () => {
          await this.triggerGitBackup(true);
        },
      });
    }

    this.addSettingTab(new OmniSyncSettingTab(this.app, this));
    this.restartTimers();

    if (this.settings.syncEnabled && this.settings.syncOnStartup) {
      this.startupTimeoutId = window.setTimeout(() => {
        this.startupTimeoutId = null;
        if (!this.unloaded) {
          void this.triggerCloudSync(false);
        }
      }, 5000);
    }
  }

  onunload(): void {
    this.unloaded = true;
    cancelActiveDesktopLoopbackOAuth();
    this.clearTimers();
    if (this.startupTimeoutId !== null) {
      window.clearTimeout(this.startupTimeoutId);
      this.startupTimeoutId = null;
    }
    if (this.saveDebounceId !== null) {
      window.clearTimeout(this.saveDebounceId);
      this.saveDebounceId = null;
      void this.saveSettings();
    }
  }

  getOwnPluginFolderName(): string {
    const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return dir.replace(/\\/g, "/").split("/").filter(Boolean).pop() || this.manifest.id;
  }

  private getSyncIndexPath(): string {
    const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return `${dir.replace(/\\/g, "/").replace(/\/+$/, "")}/sync-index.json`;
  }

  private buildVaultFileOperations(): VaultFileOperations {
    const cfgPrefix = `${this.app.vault.configDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
    return {
      writeFile: async (localPath: string, data: ArrayBuffer) => {
        if (!localPath.startsWith(cfgPrefix)) {
          const abstractFile = this.app.vault.getAbstractFileByPath(localPath);
          if (abstractFile instanceof TFile) {
            await this.app.vault.modifyBinary(abstractFile, data);
            return;
          }
        }
        await this.app.vault.adapter.writeBinary(localPath, data);
      },
      trashFile: async (localPath: string) => {
        if (!localPath.startsWith(cfgPrefix)) {
          const abstractFile = this.app.vault.getAbstractFileByPath(localPath);
          if (abstractFile instanceof TFile) {
            await this.app.fileManager.trashFile(abstractFile);
            return;
          }
        }
        if (typeof this.app.vault.adapter.trashLocal === "function") {
          await this.app.vault.adapter.trashLocal(localPath);
        } else {
          await this.app.vault.adapter.remove(localPath);
        }
      },
    };
  }

  private setStatus(text: string): void {
    this.lastStatusText = text;
    if (this.statusBarEl) {
      this.statusBarEl.setText(`OmniSync: ${text}`);
    }
  }

  private clearTimers(): void {
    if (this.syncTimerId !== null) {
      window.clearInterval(this.syncTimerId);
      this.syncTimerId = null;
    }
    if (this.gitTimerId !== null) {
      window.clearInterval(this.gitTimerId);
      this.gitTimerId = null;
    }
  }

  restartTimers(): void {
    this.clearTimers();
    if (this.unloaded) return;

    const syncMin =
      this.settings.syncIntervalMinutes > 0
        ? Math.max(1, Math.round(this.settings.syncIntervalMinutes))
        : 0;
    if (this.settings.syncEnabled && syncMin > 0) {
      this.syncTimerId = window.setInterval(() => {
        if (!this.unloaded) void this.triggerCloudSync(false);
      }, syncMin * 60 * 1000);
    }

    const gitMin =
      this.settings.gitAutoCommitIntervalMinutes > 0
        ? Math.max(1, Math.round(this.settings.gitAutoCommitIntervalMinutes))
        : 0;
    if (Platform.isDesktopApp && this.settings.gitBackupEnabled && gitMin > 0) {
      this.gitTimerId = window.setInterval(() => {
        if (!this.unloaded) void this.triggerGitBackup(false);
      }, gitMin * 60 * 1000);
    }
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutexChain.then(fn, fn);
    this.mutexChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async testGoogleConnection(): Promise<void> {
    await this.flushPendingSave();
    if (!this.settings.googleRefreshToken) {
      new Notice("Please connect Google Drive first.");
      return;
    }
    try {
      const client = new GoogleDriveSyncClient(
        this.settings,
        this.app.vault.getName(),
        this.syncIndexData,
        () => this.saveSettings(),
        (idx) => this.saveSyncIndex(idx),
        this.getOwnPluginFolderName(),
        this.buildVaultFileOperations()
      );
      await client.testConnection();
      new Notice("Google Drive connection verified.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Connection test failed: ${msg}`);
    }
  }

  async resetSyncState(disconnectAccount = false): Promise<void> {
    this.syncIndexData = { scopeKey: "", files: {}, folders: {} };
    await this.saveSyncIndex(this.syncIndexData);
    if (disconnectAccount) {
      this.settings.googleAccessToken = "";
      this.settings.googleRefreshToken = "";
      this.settings.googleTokenExpiresAt = 0;
      this.settings.syncEnabled = false;
      await this.saveSettings();
      this.restartTimers();
    }
  }

  async triggerCloudSync(showNotice: boolean): Promise<void> {
    await this.flushPendingSave();
    if (this.isSyncing) {
      if (showNotice) new Notice("Sync is already in progress.");
      return;
    }
    if (!this.settings.googleRefreshToken) {
      if (showNotice) {
        new Notice("Connect Google Drive in settings first.");
      }
      return;
    }

    this.isSyncing = true;

    try {
      await this.runExclusive(async () => {
        if (this.unloaded) return;
        this.setStatus("Syncing...");
        try {
          const client = new GoogleDriveSyncClient(
            this.settings,
            this.app.vault.getName(),
            this.syncIndexData,
            () => this.saveSettings(),
            (idx) => this.saveSyncIndex(idx),
            this.getOwnPluginFolderName(),
            this.buildVaultFileOperations()
          );
          const summary = await client.syncVault(
            this.app.vault.adapter,
            this.app.vault.configDir
          );

          const msg = `Synced (↑${summary.uploaded} ↓${summary.downloaded} ✕${
            summary.deletedLocal + summary.deletedRemote
          })`;
          this.setStatus(msg);

          if (summary.configUpdated) {
            new Notice(
              "Plugins, themes, or settings were updated from remote. Reload Obsidian to apply changes.",
              8000
            );
          }

          if (summary.skippedLargeFiles > 0 && showNotice) {
            new Notice(
              `Skipped ${summary.skippedLargeFiles} file(s) exceeding ${this.settings.maxFileSizeMB} MB limit.`
            );
          }

          if (summary.errors.length > 0) {
            console.error("OmniSync warnings/errors:", summary.errors);
            new Notice(
              `Sync finished with ${summary.errors.length} issue(s): ${summary.errors[0]}`
            );
          } else if (showNotice) {
            new Notice(msg);
          }
        } catch (err) {
          this.setStatus("Sync error");
          throw err;
        }
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error("OmniSync failed:", err);
      new Notice(`Sync error: ${errMsg}`);
    } finally {
      this.isSyncing = false;
    }
  }

  async triggerGitBackup(showNotice: boolean): Promise<void> {
    await this.flushPendingSave();
    if (!Platform.isDesktopApp) {
      if (showNotice) new Notice("Git backup is available on Desktop only.");
      return;
    }
    if (this.isBackingUp) {
      if (showNotice) new Notice("Git backup is already running.");
      return;
    }

    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      if (showNotice) new Notice("Could not determine local vault path.");
      return;
    }

    this.isBackingUp = true;

    try {
      await this.runExclusive(async () => {
        if (this.unloaded) return;
        const prevStatus = this.lastStatusText;
        this.setStatus("Git backup...");
        try {
          const res = await runGitBackup(
            adapter.getBasePath(),
            this.settings,
            this.app.vault.configDir,
            this.getOwnPluginFolderName()
          );
          this.setStatus(prevStatus === "Git backup..." ? "Idle" : prevStatus);
          if (showNotice || res.committed || res.pushed) {
            new Notice(`Git backup: ${res.message}`);
          }
        } catch (err) {
          this.setStatus("Git error");
          throw err;
        }
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error("OmniSync Git backup failed:", err);
      new Notice(`Git backup error: ${errMsg}`);
    } finally {
      this.isBackingUp = false;
    }
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<OmniSyncSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});
    if (this.settings.syncIntervalMinutes > 0) {
      this.settings.syncIntervalMinutes = Math.max(
        1,
        Math.round(this.settings.syncIntervalMinutes)
      );
    }
    if (this.settings.gitAutoCommitIntervalMinutes > 0) {
      this.settings.gitAutoCommitIntervalMinutes = Math.max(
        1,
        Math.round(this.settings.gitAutoCommitIntervalMinutes)
      );
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  saveSettingsDebounced(delayMs = 350, restartTimersAfter = false): void {
    if (restartTimersAfter) {
      this.pendingRestartTimers = true;
    }
    if (this.saveDebounceId !== null) {
      window.clearTimeout(this.saveDebounceId);
    }
    this.saveDebounceId = window.setTimeout(() => {
      void this.flushPendingSave();
    }, delayMs);
  }

  async flushPendingSave(): Promise<void> {
    if (this.saveDebounceId === null) return;
    window.clearTimeout(this.saveDebounceId);
    this.saveDebounceId = null;
    const shouldRestart = this.pendingRestartTimers;
    this.pendingRestartTimers = false;
    await this.saveSettings();
    if (shouldRestart) {
      this.restartTimers();
    }
  }

  async loadSyncIndex(): Promise<void> {
    const indexPath = this.getSyncIndexPath();
    try {
      if (await this.app.vault.adapter.exists(indexPath)) {
        const text = await this.app.vault.adapter.read(indexPath);
        const parsed = JSON.parse(text) as Partial<SyncIndexData>;
        this.syncIndexData = {
          scopeKey: parsed.scopeKey ?? "",
          files: parsed.files ?? {},
          folders: parsed.folders ?? {},
        };
        return;
      }
    } catch (err) {
      console.warn("Could not read sync-index.json, starting with fresh index:", err);
    }

    if (this.settings.syncIndex && Object.keys(this.settings.syncIndex).length > 0) {
      const migratedFiles: SyncIndexData["files"] = {};
      for (const [k, v] of Object.entries(this.settings.syncIndex)) {
        migratedFiles[k] = { ...v, sha256: v.sha256 ?? "" };
      }
      this.syncIndexData = {
        scopeKey: buildSyncScopeKey(this.settings, this.app.vault.getName()),
        files: migratedFiles,
        folders: {},
      };
      delete this.settings.syncIndex;
      await this.saveSyncIndex(this.syncIndexData);
      await this.saveSettings();
    }
  }

  async saveSyncIndex(data: SyncIndexData): Promise<void> {
    this.syncIndexData = data;
    const indexPath = this.getSyncIndexPath();
    const dir = indexPath.slice(0, indexPath.lastIndexOf("/"));
    if (dir && !(await this.app.vault.adapter.exists(dir))) {
      await this.app.vault.adapter.mkdir(dir);
    }
    await this.app.vault.adapter.write(indexPath, JSON.stringify(data));
  }
}
