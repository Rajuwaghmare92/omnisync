import { App, Modal, Notice, Platform, Setting } from "obsidian";
import { decodeTransferBundle, isPinProtectedBundle } from "./crypto";
import {
  formatErrorWithHint,
  isPluginExcluded,
  toggleExcludedPluginPath,
  validateGoogleClientId,
  validateGoogleClientSecret,
} from "./diagnostics";
import { runDesktopLoopbackOAuth } from "./googleDrive";
import type OmniSyncPlugin from "./main";

export class SetupWizardModal extends Modal {
  private step: 1 | 2 | 3 = 1;
  private mode: "primary" | "pair" = Platform.isDesktopApp ? "primary" : "pair";
  private bundleInput = "";
  private transferPin = "";
  private isSigningIn = false;
  private showPassword = false;
  private pairedWithE2ee = false;
  private closed = false;

  constructor(
    app: App,
    private plugin: OmniSyncPlugin,
    private onComplete?: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    this.render();
  }

  onClose(): void {
    this.closed = true;
    void this.plugin.flushPendingSave();
  }

  private render(): void {
    if (this.closed) return;
    const { contentEl } = this;
    contentEl.empty();

    const isConnected = Boolean(this.plugin.settings.googleRefreshToken);
    contentEl.createEl("h2", { text: `Omni GitDrive Sync Setup (${this.step}/3)` });

    if (this.step === 1) {
      contentEl.createEl("p", {
        text: "Follow these 3 quick steps to connect Google Drive safely. Your existing notes are never overwritten—conflicts keep both copies.",
      });

      new Setting(contentEl)
        .setName("How are you setting up this device?")
        .setDesc(
          Platform.isDesktopApp
            ? "Choose 'Primary device' if this is your first computer, or 'Pair existing' if you already connected another device."
            : "On mobile, pairing via setup bundle from Desktop is fastest (takes 10 seconds)."
        )
        .addDropdown((dd) =>
          dd
            .addOption("primary", "Primary device (Google OAuth credentials)")
            .addOption("pair", "Pair with another device (setup bundle)")
            .setValue(this.mode)
            .onChange((val) => {
              this.mode = val === "primary" ? "primary" : "pair";
            })
        );

      new Setting(contentEl)
        .setName("Need a Google OAuth Client ID?")
        .setDesc(
          "Free 3-minute setup. Tip: switch OAuth consent screen to 'In production' so Google logins don't expire after 7 days."
        )
        .addButton((btn) =>
          btn.setButtonText("Open visual guide").onClick(() => {
            window.open(
              "https://rajuwaghmare92.github.io/omnisync/#how-to-use",
              "_blank",
              "noopener,noreferrer"
            );
          })
        );

      const nav = new Setting(contentEl).addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close())
      );
      if (isConnected) {
        nav.addButton((btn) =>
          btn.setButtonText("Reconnect / Change account").onClick(() => {
            this.step = 2;
            this.render();
          })
        );
      }
      nav.addButton((btn) =>
        btn
          .setButtonText(isConnected ? "Continue to Step 3" : "Next")
          .setCta()
          .onClick(() => {
            this.step = isConnected ? 3 : 2;
            this.render();
          })
      );
      return;
    }

    if (this.step === 2) {
      if (this.mode === "pair") {
        contentEl.createEl("p", {
          text: "On your already-connected Desktop device, click 'Copy bundle' (or 'Show QR'), then paste it below.",
        });

        new Setting(contentEl)
          .setName("Setup bundle")
          .setDesc("Starts with OMNISYNC1: or OMNISYNC2:.")
          .addText((text) =>
            text
              .setPlaceholder("OMNISYNC1:... or OMNISYNC2:...")
              .setValue(this.bundleInput)
              .onChange((val) => {
                this.bundleInput = val.trim();
              })
          );

        new Setting(contentEl)
          .setName("Transfer PIN (optional)")
          .setDesc("Only needed if the bundle starts with OMNISYNC2:.")
          .addText((text) => {
            text.inputEl.type = "password";
            text
              .setPlaceholder("Transfer PIN")
              .setValue(this.transferPin)
              .onChange((val) => {
                this.transferPin = val.trim();
              });
          });

        new Setting(contentEl)
          .addButton((btn) =>
            btn.setButtonText("Back").onClick(() => {
              this.step = 1;
              this.render();
            })
          )
          .addButton((btn) =>
            btn
              .setButtonText("Import & continue")
              .setCta()
              .onClick(async () => {
                if (!this.bundleInput) {
                  new Notice("Paste your setup bundle first.");
                  return;
                }
                if (isPinProtectedBundle(this.bundleInput) && !this.transferPin) {
                  new Notice("Enter the Transfer PIN for this OMNISYNC2 bundle.");
                  return;
                }
                try {
                  const b = await decodeTransferBundle(this.bundleInput, this.transferPin);
                  await this.plugin.resetSyncState(false);
                  this.plugin.settings.googleClientId = b.cid;
                  this.plugin.settings.googleClientSecret = b.cs;
                  this.plugin.settings.googleRefreshToken = b.rt;
                  this.plugin.settings.googleAccessToken = "";
                  this.plugin.settings.googleTokenExpiresAt = 0;
                  this.plugin.settings.remoteRootFolderName = b.root;
                  this.plugin.settings.encryptionEnabled = b.e2ee;
                  this.pairedWithE2ee = b.e2ee;
                  await this.plugin.saveSettings();
                  new Notice("Connected to Google Drive!");
                  this.step = 3;
                  this.render();
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  new Notice(`Import failed: ${formatErrorWithHint(msg)}`, 10000);
                }
              })
          );
        return;
      }

      // Primary device OAuth setup
      contentEl.createEl("p", {
        text: "Paste your Google Cloud OAuth 2.0 Desktop app credentials below.",
      });

      new Setting(contentEl)
        .setName("Google OAuth Client ID")
        .setDesc("Ends with .apps.googleusercontent.com")
        .addText((text) =>
          text
            .setPlaceholder("xxxx.apps.googleusercontent.com")
            .setValue(this.plugin.settings.googleClientId)
            .onChange((val) => {
              this.plugin.settings.googleClientId = val.trim();
              this.plugin.saveSettingsDebounced();
            })
        );

      new Setting(contentEl)
        .setName("Google OAuth Client Secret")
        .setDesc("Usually starts with GOCSPX-...")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("GOCSPX-...")
            .setValue(this.plugin.settings.googleClientSecret)
            .onChange((val) => {
              this.plugin.settings.googleClientSecret = val.trim();
              this.plugin.saveSettingsDebounced();
            });
        });

      new Setting(contentEl)
        .addButton((btn) =>
          btn.setButtonText("Back").onClick(() => {
            this.step = 1;
            this.render();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText(
              Platform.isDesktopApp
                ? this.isSigningIn
                  ? "Waiting for browser..."
                  : "Sign in with Google"
                : "Save & use manual sign-in"
            )
            .setCta()
            .setDisabled(this.isSigningIn)
            .onClick(async () => {
              await this.plugin.flushPendingSave();
              const idCheck = validateGoogleClientId(this.plugin.settings.googleClientId);
              if (!idCheck.valid) {
                new Notice(idCheck.message ?? "Invalid Google OAuth Client ID.", 8000);
                return;
              }
              const secretCheck = validateGoogleClientSecret(
                this.plugin.settings.googleClientSecret
              );
              if (!secretCheck.valid) {
                new Notice(secretCheck.message ?? "Invalid Google OAuth Client Secret.", 8000);
                return;
              }
              if (secretCheck.message) {
                new Notice(secretCheck.message, 6000);
              }

              if (!Platform.isDesktopApp) {
                new Notice(
                  "Credentials saved! Use 'Direct browser sign-in' below in Settings to finish connecting on mobile."
                );
                this.close();
                this.onComplete?.();
                return;
              }

              this.isSigningIn = true;
              this.render();
              try {
                new Notice("Complete Google sign-in in your browser...");
                const tokens = await runDesktopLoopbackOAuth(
                  this.plugin.settings.googleClientId,
                  this.plugin.settings.googleClientSecret
                );
                await this.plugin.resetSyncState(false);
                this.plugin.settings.googleAccessToken = tokens.accessToken;
                if (tokens.refreshToken) {
                  this.plugin.settings.googleRefreshToken = tokens.refreshToken;
                }
                this.plugin.settings.googleTokenExpiresAt = tokens.expiresAt;
                this.pairedWithE2ee = false;
                await this.plugin.saveSettings();
                new Notice("Connected to Google Drive!");
                this.step = 3;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                new Notice(`Google sign-in failed: ${formatErrorWithHint(msg)}`, 10000);
              } finally {
                this.isSigningIn = false;
                if (!this.closed) {
                  this.render();
                }
              }
            })
        );
      return;
    }

    // Step 3: Security & Preview first sync
    contentEl.createEl("p", {
      text: this.pairedWithE2ee
        ? "You're connected! Your paired device uses End-to-End Encryption—enter the exact same passphrase below before syncing."
        : "You're connected! Optionally enable End-to-End Encryption (AES-256-GCM) and preview your first sync safely.",
    });

    new Setting(contentEl)
      .setName("Enable end-to-end encryption (AES-256-GCM)")
      .setDesc(
        this.pairedWithE2ee
          ? "Required for this paired vault so existing encrypted notes can be decrypted."
          : "Encrypts files locally before upload. Use the exact same passphrase on all devices."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.encryptionEnabled)
          .setDisabled(this.pairedWithE2ee)
          .onChange(async (val) => {
            if (this.pairedWithE2ee) return;
            this.plugin.settings.encryptionEnabled = val;
            await this.plugin.saveSettings();
            this.render();
          })
      );

    if (this.plugin.settings.encryptionEnabled) {
      new Setting(contentEl)
        .setName("E2EE passphrase")
        .setDesc("Never uploaded anywhere. Keep a safe copy—lost passphrases cannot be recovered.")
        .addText((text) => {
          text.inputEl.type = this.showPassword ? "text" : "password";
          text
            .setPlaceholder("Strong passphrase")
            .setValue(this.plugin.settings.encryptionPassword)
            .onChange((val) => {
              this.plugin.settings.encryptionPassword = val;
              this.plugin.saveSettingsDebounced();
            });
        })
        .addButton((btn) =>
          btn.setButtonText(this.showPassword ? "Hide" : "Show").onClick(() => {
            this.showPassword = !this.showPassword;
            this.render();
          })
        );
    }

    new Setting(contentEl)
      .setName("Enable automatic Google Drive sync")
      .setDesc("Sync automatically on startup and on the configured interval.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.syncEnabled)
          .onChange(async (val) => {
            this.plugin.settings.syncEnabled = val;
            await this.plugin.saveSettings();
            this.plugin.restartTimers();
          })
      );

    const ensureE2eePassphraseReady = (): boolean => {
      if (
        this.plugin.settings.encryptionEnabled &&
        !this.plugin.settings.encryptionPassword.trim()
      ) {
        new Notice(
          "Enter your E2EE passphrase first (or turn off End-to-end encryption).",
          8000
        );
        return false;
      }
      return true;
    };

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Done").onClick(async () => {
          await this.plugin.flushPendingSave();
          if (!ensureE2eePassphraseReady()) return;
          this.close();
          this.onComplete?.();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Preview first sync")
          .setCta()
          .onClick(async () => {
            await this.plugin.flushPendingSave();
            if (!ensureE2eePassphraseReady()) return;
            this.close();
            this.onComplete?.();
            await this.plugin.previewCloudSync();
          })
      );
  }
}

export class PluginExclusionModal extends Modal {
  private closed = false;

  constructor(
    app: App,
    private plugin: OmniSyncPlugin,
    private onChanged?: () => void
  ) {
    super(app);
  }

  onClose(): void {
    this.closed = true;
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Choose plugins to exclude from sync" });
    contentEl.createEl("p", {
      text: "Checked plugins will be skipped during Google Drive sync (useful for heavy or desktop-only plugins). Omni GitDrive Sync is always excluded automatically.",
    });

    const configDir = this.app.vault.configDir.replace(/\\/g, "/").replace(/\/+$/, "");
    const pluginsDir = `${configDir}/plugins`;
    const ownFolder = this.plugin.getOwnPluginFolderName();
    const skipFolders = new Set(["omni-gitdrive-sync", "omnisync", ownFolder]);

    let folders: string[] = [];
    try {
      const listed = await this.app.vault.adapter.list(pluginsDir);
      if (this.closed) return;
      folders = listed.folders
        .map((f) => f.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "")
        .filter((name) => Boolean(name) && !skipFolders.has(name))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      if (this.closed) return;
      folders = [];
    }

    if (folders.length === 0) {
      contentEl.createEl("p", { text: "No other installed plugins found." });
    } else {
      const listEl = contentEl.createDiv({ cls: "omnisync-modal-list" });
      for (const folder of folders) {
        if (this.closed) return;
        let displayName = folder;
        try {
          const manifestPath = `${pluginsDir}/${folder}/manifest.json`;
          if (await this.app.vault.adapter.exists(manifestPath)) {
            if (this.closed) return;
            const parsed = JSON.parse(
              await this.app.vault.adapter.read(manifestPath)
            ) as { name?: string };
            if (this.closed) return;
            if (parsed.name) displayName = `${parsed.name} (${folder})`;
          }
        } catch {
          // Fall back to folder name if manifest can't be read
        }
        if (this.closed) return;

        const isExcluded = isPluginExcluded(this.plugin.settings.excludedPaths, folder);
        const row = new Setting(listEl)
          .setName(displayName)
          .setDesc(isExcluded ? "Excluded from Drive sync" : "Synced with Drive");

        row.addToggle((toggle) =>
          toggle.setValue(isExcluded).onChange(async (val) => {
            this.plugin.settings.excludedPaths = toggleExcludedPluginPath(
              this.plugin.settings.excludedPaths,
              folder,
              val
            );
            row.setDesc(val ? "Excluded from Drive sync" : "Synced with Drive");
            await this.plugin.saveSettings();
            this.onChanged?.();
          })
        );
      }
    }

    if (this.closed) return;
    new Setting(contentEl).addButton((btn) =>
      btn
        .setButtonText("Done")
        .setCta()
        .onClick(() => this.close())
    );
  }
}
