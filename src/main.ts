import { FileSystemAdapter, Notice, Platform, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import { buildDiagnosticReport, formatErrorWithHint } from "./diagnostics";
import { initializeGitRepository, runGitBackup } from "./gitBackup";
import {
  buildSyncScopeKey,
  cancelActiveDesktopLoopbackOAuth,
  GoogleDriveSyncClient,
} from "./googleDrive";
import { OmniSyncSettingTab } from "./settingsTab";
import { PluginExclusionModal, SetupWizardModal } from "./setupWizardModal";
import { SyncHistoryModal, SyncPreviewModal } from "./syncModals";
import {
  DEFAULT_SETTINGS,
  type OmniSyncSettings,
  type SyncIndexData,
  type SyncLogEntry,
  type VaultFileOperations,
} from "./types";
import { shouldSyncPath } from "./vaultScanner";

export default class OmniSyncPlugin extends Plugin {
  settings: OmniSyncSettings = { ...DEFAULT_SETTINGS };
  syncIndexData: SyncIndexData = { scopeKey: "", files: {}, folders: {} };
  syncHistory: SyncLogEntry[] = [];
  lastStatusText = "Idle";

  private startupTimeoutId: number | null = null;
  private syncTimerId: number | null = null;
  private gitTimerId: number | null = null;
  private editSyncTimeoutId: number | null = null;
  private saveDebounceId: number | null = null;
  private pendingRestartTimers = false;
  private statusBarEl: HTMLElement | null = null;

  private isSyncing = false;
  private isBackingUp = false;
  private syncEpoch = 0;
  private mutexChain: Promise<void> = Promise.resolve();
  private unloaded = false;

  async onload(): Promise<void> {
    this.unloaded = false;
    await this.loadSettings();
    await this.loadSyncIndex();

    if (Platform.isDesktopApp) {
      this.statusBarEl = this.addStatusBarItem();
      this.statusBarEl.addClass("omnisync-clickable-status");
      this.statusBarEl.setAttribute("aria-label", "Click to view OmniSync history");
      this.registerDomEvent(this.statusBarEl, "click", () => {
        this.openSyncHistoryModal();
      });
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

    this.addCommand({
      id: "preview-cloud-sync",
      name: "Preview Google Drive sync changes (dry run)",
      callback: async () => {
        await this.previewCloudSync();
      },
    });

    this.addCommand({
      id: "view-sync-history",
      name: "View sync history",
      callback: () => {
        this.openSyncHistoryModal();
      },
    });

    this.addCommand({
      id: "open-setup-wizard",
      name: "Open guided setup wizard",
      callback: () => {
        this.openSetupWizard();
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

    this.registerDomEvent(window, "beforeunload", () => {
      void this.flushPendingSave();
    });

    const onVaultChange = (file: TAbstractFile) => {
      if (!(file instanceof TFile)) return;
      if (
        !shouldSyncPath(
          file.path,
          this.app.vault.configDir,
          this.settings,
          this.getOwnPluginFolderName()
        )
      ) {
        return;
      }
      this.scheduleSyncOnEdit();
    };
    this.registerEvent(this.app.vault.on("modify", onVaultChange));
    this.registerEvent(this.app.vault.on("create", onVaultChange));
    this.registerEvent(this.app.vault.on("delete", onVaultChange));
    this.registerEvent(this.app.vault.on("rename", onVaultChange));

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
    if (this.editSyncTimeoutId !== null) {
      window.clearTimeout(this.editSyncTimeoutId);
      this.editSyncTimeoutId = null;
    }
    if (this.saveDebounceId !== null) {
      window.clearTimeout(this.saveDebounceId);
      this.saveDebounceId = null;
      this.pendingRestartTimers = false;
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
          if (abstractFile instanceof TFile || abstractFile instanceof TFolder) {
            await this.app.fileManager.trashFile(abstractFile);
            return;
          }
        }
        if (typeof this.app.vault.adapter.trashLocal === "function") {
          await this.app.vault.adapter.trashLocal(localPath);
        } else {
          const stat = await this.app.vault.adapter.stat(localPath);
          if (stat?.type === "folder" && typeof this.app.vault.adapter.rmdir === "function") {
            await this.app.vault.adapter.rmdir(localPath, false);
          } else {
            await this.app.vault.adapter.remove(localPath);
          }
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
    this.syncEpoch++;
    if (disconnectAccount) {
      this.settings.googleAccessToken = "";
      this.settings.googleRefreshToken = "";
      this.settings.googleTokenExpiresAt = 0;
      this.settings.syncEnabled = false;
      await this.saveSettings();
      this.restartTimers();
    }
    await this.runExclusive(async () => {
      this.syncIndexData = { scopeKey: "", files: {}, folders: {} };
      await this.saveSyncIndex(this.syncIndexData);
    });
  }

  openSyncHistoryModal(): void {
    new SyncHistoryModal(this.app, this.syncHistory).open();
  }

  openSetupWizard(onComplete?: () => void): void {
    new SetupWizardModal(this.app, this, onComplete).open();
  }

  openPluginExclusionModal(onChanged?: () => void): void {
    new PluginExclusionModal(this.app, this, onChanged).open();
  }

  getDiagnosticReport(): string {
    const platform = Platform.isIosApp
      ? "iOS"
      : Platform.isAndroidApp
      ? "Android"
      : Platform.isMacOS
      ? "macOS"
      : Platform.isWin
      ? "Windows"
      : Platform.isLinux
      ? "Linux"
      : Platform.isDesktopApp
      ? "Desktop"
      : "Mobile";
    return buildDiagnosticReport({
      pluginVersion: this.manifest?.version ?? "unknown",
      platform,
      lastStatusText: this.lastStatusText,
      settings: this.settings,
      syncHistory: this.syncHistory,
    });
  }

  private scheduleSyncOnEdit(): void {
    if (
      this.unloaded ||
      !this.settings.syncEnabled ||
      !this.settings.googleRefreshToken ||
      this.settings.syncOnEditDelaySeconds <= 0 ||
      this.isSyncing
    ) {
      return;
    }
    if (this.editSyncTimeoutId !== null) {
      window.clearTimeout(this.editSyncTimeoutId);
    }
    const delayMs = Math.max(5, this.settings.syncOnEditDelaySeconds) * 1000;
    this.editSyncTimeoutId = window.setTimeout(() => {
      this.editSyncTimeoutId = null;
      if (!this.unloaded && !this.isSyncing) {
        void this.triggerCloudSync(false);
      }
    }, delayMs);
  }

  async previewCloudSync(): Promise<void> {
    await this.flushPendingSave();
    if (this.isSyncing) {
      new Notice("Sync is already in progress.");
      return;
    }
    if (!this.settings.googleRefreshToken) {
      new Notice("Connect Google Drive in settings first.");
      return;
    }
    new Notice("Scanning vault & Google Drive for preview...");
    try {
      await this.runExclusive(async () => {
        if (this.unloaded) return;
        const client = new GoogleDriveSyncClient(
          this.settings,
          this.app.vault.getName(),
          this.syncIndexData,
          () => this.saveSettings(),
          async () => {},
          this.getOwnPluginFolderName(),
          this.buildVaultFileOperations()
        );
        const summary = await client.syncVault(
          this.app.vault.adapter,
          this.app.vault.configDir,
          { dryRun: true }
        );
        new SyncPreviewModal(this.app, summary, () => this.triggerCloudSync(true)).open();
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Preview failed: ${formatErrorWithHint(msg)}`, 10000);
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
    const epoch = this.syncEpoch;

    try {
      await this.runExclusive(async () => {
        if (this.unloaded || epoch !== this.syncEpoch) return;
        this.setStatus("Syncing...");
        try {
          const client = new GoogleDriveSyncClient(
            this.settings,
            this.app.vault.getName(),
            this.syncIndexData,
            () => this.saveSettings(),
            async (idx) => {
              if (epoch === this.syncEpoch && !this.unloaded) {
                await this.saveSyncIndex(idx);
              }
            },
            this.getOwnPluginFolderName(),
            this.buildVaultFileOperations()
          );
          const summary = await client.syncVault(
            this.app.vault.adapter,
            this.app.vault.configDir
          );
          if (epoch !== this.syncEpoch) return;

          const msg = `Synced (↑${summary.uploaded} ↓${summary.downloaded} ✕${
            summary.deletedLocal + summary.deletedRemote
          })`;
          this.setStatus(msg);

          this.syncHistory.unshift({
            timestamp: Date.now(),
            uploaded: summary.uploaded,
            downloaded: summary.downloaded,
            deletedLocal: summary.deletedLocal,
            deletedRemote: summary.deletedRemote,
            conflicts: summary.conflicts,
            errors: summary.errors,
            conflictPaths: summary.conflictPaths,
            actions: summary.actions,
            incrementalUsed: summary.incrementalUsed,
          });
          if (this.syncHistory.length > 20) {
            this.syncHistory.length = 20;
          }

          if (summary.conflictPaths.length > 0) {
            new Notice(
              `Sync saved ${summary.conflictPaths.length} conflict copy(ies): ${summary.conflictPaths[0]}`,
              10000
            );
          }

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
              `Sync finished with ${summary.errors.length} issue(s): ${formatErrorWithHint(
                summary.errors[0]
              )}`,
              10000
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
      new Notice(`Sync error: ${formatErrorWithHint(errMsg)}`, 10000);
    } finally {
      this.isSyncing = false;
    }
  }

  async setupGitInVault(remoteUrl: string): Promise<void> {
    await this.flushPendingSave();
    if (!Platform.isDesktopApp) {
      new Notice("Git setup is available on Desktop only.");
      return;
    }
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("Could not determine local vault path.");
      return;
    }
    try {
      const msg = await this.runExclusive(() =>
        initializeGitRepository(
          adapter.getBasePath(),
          remoteUrl,
          this.app.vault.configDir,
          this.getOwnPluginFolderName()
        )
      );
      new Notice(msg);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      new Notice(`Git setup failed: ${formatErrorWithHint(errMsg)}`, 10000);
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
    const backupPath = `${indexPath}.bak`;
    const tryParseIndex = async (p: string): Promise<SyncIndexData | null> => {
      if (!(await this.app.vault.adapter.exists(p))) return null;
      const text = await this.app.vault.adapter.read(p);
      const parsed = JSON.parse(text) as Partial<SyncIndexData>;
      return {
        scopeKey: parsed.scopeKey ?? "",
        rootFolderId: parsed.rootFolderId,
        bootstrapped: parsed.bootstrapped,
        files: parsed.files ?? {},
        folders: parsed.folders ?? {},
      };
    };

    try {
      const primary = await tryParseIndex(indexPath);
      if (primary) {
        this.syncIndexData = primary;
        return;
      }
    } catch (err) {
      console.warn("Primary sync-index.json corrupted, attempting backup recovery:", err);
      try {
        const recovered = await tryParseIndex(backupPath);
        if (recovered) {
          this.syncIndexData = recovered;
          await this.saveSyncIndex(recovered);
          new Notice("OmniSync recovered sync-index.json from backup after an unexpected shutdown.");
          return;
        }
      } catch (bakErr) {
        console.warn("Backup sync-index.json.bak also unreadable:", bakErr);
      }
      new Notice(
        "Warning: OmniSync sync-index.json was corrupted and reset. Check for conflict copies after next sync.",
        8000
      );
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
    const tmpPath = `${indexPath}.tmp`;
    const bakPath = `${indexPath}.bak`;
    const dir = indexPath.slice(0, indexPath.lastIndexOf("/"));
    if (dir && !(await this.app.vault.adapter.exists(dir))) {
      let cur = "";
      for (const seg of dir.split("/").filter(Boolean)) {
        cur = cur ? `${cur}/${seg}` : seg;
        if (!(await this.app.vault.adapter.exists(cur))) {
          await this.app.vault.adapter.mkdir(cur);
        }
      }
    }
    const serialized = JSON.stringify(data);
    const adapter = this.app.vault.adapter;
    if (typeof adapter.rename === "function") {
      // Write tmp -> copy/backup previous -> atomic rename tmp -> indexPath
      await adapter.write(tmpPath, serialized);
      if (await adapter.exists(indexPath)) {
        try {
          if (await adapter.exists(bakPath)) {
            await adapter.remove(bakPath);
          }
          await adapter.rename(indexPath, bakPath);
        } catch {
          await adapter.remove(indexPath).catch(() => undefined);
        }
      }
      await adapter.rename(tmpPath, indexPath);
    } else {
      await adapter.write(indexPath, serialized);
    }
  }
}
