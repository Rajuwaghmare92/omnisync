import { App, Notice, Platform, PluginSettingTab, Setting, TextComponent } from "obsidian";
import {
  decodeTransferBundle,
  encodeTransferBundle,
  isPinProtectedBundle,
} from "./crypto";
import {
  formatErrorWithHint,
  validateGoogleClientId,
  validateGoogleClientSecret,
} from "./diagnostics";
import {
  buildGoogleAuthUrl,
  DEFAULT_REDIRECT_URI,
  exchangeGoogleAuthCode,
  generatePkcePair,
  runDesktopLoopbackOAuth,
} from "./googleDrive";
import type OmniSyncPlugin from "./main";
import { QrPairingModal } from "./syncModals";

export class OmniSyncSettingTab extends PluginSettingTab {
  private authCodeInput = "";
  private importBundleInput = "";
  private exportTransferPin = "";
  private importTransferPin = "";
  private precomputedPkceChallenge = "";
  private isSigningIn = false;

  constructor(app: App, private plugin: OmniSyncPlugin) {
    super(app, plugin);
  }

  private bindBlurFlush(text: TextComponent): void {
    text.inputEl.addEventListener("blur", () => {
      void this.plugin.flushPendingSave();
    });
  }

  /**
   * Pre-generates and persists a PKCE verifier+challenge before the user taps "Open sign-in link"
   * so navigation runs synchronously inside the tap gesture (never blocked by iOS WKWebView popup rules)
   * AND survives iOS suspending Obsidian while the user switches to Safari + 2FA Authenticator.
   */
  private async preparePkceReady(): Promise<void> {
    const pkce = await generatePkcePair();
    this.precomputedPkceChallenge = pkce.codeChallenge;
    this.plugin.settings.pendingPkceVerifier = pkce.codeVerifier;
    this.plugin.settings.pendingPkceChallenge = pkce.codeChallenge;
    await this.plugin.saveSettings();
  }

  private bindValidatedBlur(
    text: TextComponent,
    normalizeAndGetValue: (raw: string) => string
  ): void {
    text.inputEl.addEventListener("blur", () => {
      const normalized = normalizeAndGetValue(text.inputEl.value);
      text.setValue(normalized);
      void this.plugin.flushPendingSave();
    });
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.authCodeInput = "";
    this.importBundleInput = "";
    this.exportTransferPin = "";
    this.importTransferPin = "";

    if (
      this.plugin.settings.pendingPkceVerifier &&
      this.plugin.settings.pendingPkceChallenge
    ) {
      this.precomputedPkceChallenge = this.plugin.settings.pendingPkceChallenge;
    } else if (!this.precomputedPkceChallenge) {
      void this.preparePkceReady();
    }

    new Setting(containerEl)
      .setName("Support & feedback")
      .setDesc(
        "Facing an issue or have a feature request? Email qa.rajuofficial@gmail.com (attach diagnostics below—never includes tokens or notes). Also available for custom app & plugin development."
      )
      .addButton((btn) =>
        btn.setButtonText("Copy diagnostics").onClick(async () => {
          try {
            await navigator.clipboard.writeText(this.plugin.getDiagnosticReport());
            new Notice(
              "Safe diagnostic report copied! Paste it into your email to qa.rajuofficial@gmail.com."
            );
          } catch (err) {
            new Notice(
              `Could not copy diagnostics: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Email support").onClick(() => {
          window.open("mailto:qa.rajuofficial@gmail.com", "_blank");
        })
      );

    // --- Section 1: Google Drive ---
    new Setting(containerEl).setName("Google Drive sync").setHeading();

    const isConnected = Boolean(this.plugin.settings.googleRefreshToken);
    const lastSyncStr = this.plugin.settings.lastSyncTime
      ? `Last sync: ${new Date(this.plugin.settings.lastSyncTime).toLocaleString()}`
      : "Never synced — click Preview first to safely review uploads & downloads before syncing";
    containerEl.createEl("p", {
      text: isConnected
        ? `Connected (${this.plugin.lastStatusText} • ${lastSyncStr})`
        : "Not connected. Enter your Google Cloud Desktop OAuth Client ID and Client Secret below, or import a setup bundle from another connected device.",
      cls: isConnected ? "omnisync-status-ok" : "omnisync-status-warn",
    });

    if (isConnected) {
      new Setting(containerEl)
        .setName("Quick actions")
        .setDesc("Trigger a sync, preview pending changes, view recent logs, test connectivity, or disconnect.")
        .addButton((btn) =>
          btn
            .setButtonText("Sync now")
            .setCta()
            .onClick(async () => {
              await this.plugin.triggerCloudSync(true);
              this.display();
            })
        )
        .addButton((btn) =>
          btn.setButtonText("Preview").onClick(async () => {
            await this.plugin.previewCloudSync();
          })
        )
        .addButton((btn) =>
          btn.setButtonText("Sync log").onClick(() => {
            this.plugin.openSyncHistoryModal();
          })
        )
        .addButton((btn) =>
          btn.setButtonText("Test connection").onClick(async () => {
            await this.plugin.testGoogleConnection();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText("Disconnect")
            .setWarning()
            .onClick(async () => {
              await this.plugin.resetSyncState(true);
              new Notice("Disconnected from Google Drive and cleared local sync state.");
              this.display();
            })
        );

      new Setting(containerEl)
        .setName("Pair another device (QR code or setup bundle)")
        .setDesc(
          "Optional Transfer PIN encrypts the bundle. Your E2EE password is always excluded for security."
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("Optional Transfer PIN")
            .onChange((val) => {
              this.exportTransferPin = val.trim();
            });
        })
        .addButton((btn) =>
          btn.setButtonText("Show QR").onClick(async () => {
            const bundle = await encodeTransferBundle(
              {
                v: 1,
                cid: this.plugin.settings.googleClientId,
                cs: this.plugin.settings.googleClientSecret,
                rt: this.plugin.settings.googleRefreshToken,
                root: this.plugin.settings.remoteRootFolderName,
                e2ee: this.plugin.settings.encryptionEnabled,
              },
              this.exportTransferPin
            );
            new QrPairingModal(this.app, bundle, Boolean(this.exportTransferPin)).open();
          })
        )
        .addButton((btn) =>
          btn.setButtonText("Copy bundle").onClick(async () => {
            const bundle = await encodeTransferBundle(
              {
                v: 1,
                cid: this.plugin.settings.googleClientId,
                cs: this.plugin.settings.googleClientSecret,
                rt: this.plugin.settings.googleRefreshToken,
                root: this.plugin.settings.remoteRootFolderName,
                e2ee: this.plugin.settings.encryptionEnabled,
              },
              this.exportTransferPin
            );
            try {
              await navigator.clipboard.writeText(bundle);
              new Notice(
                this.exportTransferPin
                  ? "PIN-protected setup bundle copied!"
                  : "Setup bundle copied! Paste it into 'Import setup bundle' on your iPhone/other device."
              );
            } catch (err) {
              new Notice(
                `Could not access clipboard: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          })
        );
    }

    new Setting(containerEl)
      .setName("Enable automatic Google Drive sync")
      .setDesc("Sync your vault automatically on startup and on the configured schedule.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.syncEnabled)
          .onChange(async (val) => {
            this.plugin.settings.syncEnabled = val;
            await this.plugin.saveSettings();
            this.plugin.restartTimers();
          })
      );

    new Setting(containerEl)
      .setName("Import setup bundle (fast iOS / mobile setup)")
      .setDesc("Paste an OMNISYNC1 or OMNISYNC2 setup bundle (plus Transfer PIN if PIN-protected).")
      .addText((text) =>
        text
          .setPlaceholder("OMNISYNC1:... or OMNISYNC2:...")
          .setValue(this.importBundleInput)
          .onChange((val) => {
            this.importBundleInput = val.trim();
          })
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("Transfer PIN (if set)").onChange((val) => {
          this.importTransferPin = val.trim();
        });
      })
      .addButton((btn) =>
        btn.setButtonText("Import").onClick(async () => {
          if (!this.importBundleInput) {
            new Notice("Paste the setup bundle first.");
            return;
          }
          if (isPinProtectedBundle(this.importBundleInput) && !this.importTransferPin) {
            new Notice("Enter the Transfer PIN for this OMNISYNC2 bundle.");
            return;
          }
          try {
            const b = await decodeTransferBundle(this.importBundleInput, this.importTransferPin);
            await this.plugin.resetSyncState(false);
            this.plugin.settings.googleClientId = b.cid;
            this.plugin.settings.googleClientSecret = b.cs;
            this.plugin.settings.googleRefreshToken = b.rt;
            this.plugin.settings.googleAccessToken = "";
            this.plugin.settings.googleTokenExpiresAt = 0;
            this.plugin.settings.remoteRootFolderName = b.root;
            this.plugin.settings.encryptionEnabled = b.e2ee;
            this.importBundleInput = "";
            this.importTransferPin = "";
            await this.plugin.saveSettings();
            new Notice(
              b.e2ee
                ? "Connected! Enter your E2EE encryption password below, then tap Sync now."
                : "Connected to Google Drive! Tap Sync now to start."
            );
            this.display();
          } catch (err) {
            new Notice(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        })
      );

    new Setting(containerEl)
      .setName("Quick setup")
      .setDesc("Step-by-step wizard or visual Google Cloud OAuth checklist.")
      .addButton((btn) =>
        btn
          .setButtonText("Setup wizard")
          .onClick(() => {
            this.plugin.openSetupWizard(() => this.display());
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Setup guide").onClick(() => {
          window.open(
            "https://rajuwaghmare92.github.io/omnisync/#how-to-use",
            "_blank",
            "noopener,noreferrer"
          );
        })
      );

    new Setting(containerEl)
      .setName("Google OAuth Client ID")
      .setDesc("From Google Cloud Console (OAuth 2.0 Desktop app client, ends with .apps.googleusercontent.com).")
      .addText((text) => {
        this.bindBlurFlush(text);
        text
          .setPlaceholder("xxxx.apps.googleusercontent.com")
          .setValue(this.plugin.settings.googleClientId)
          .onChange((val) => {
            this.plugin.settings.googleClientId = val.trim();
            this.plugin.saveSettingsDebounced();
          });
      });

    new Setting(containerEl)
      .setName("Google OAuth Client Secret")
      .addText((text) => {
        text.inputEl.type = "password";
        this.bindBlurFlush(text);
        text
          .setPlaceholder("GOCSPX-...")
          .setValue(this.plugin.settings.googleClientSecret)
          .onChange((val) => {
            this.plugin.settings.googleClientSecret = val.trim();
            this.plugin.saveSettingsDebounced();
          });
      });

    if (Platform.isDesktopApp) {
      new Setting(containerEl)
        .setName("One-click Google sign-in (Desktop)")
        .setDesc("Opens your browser and completes Google authorization automatically.")
        .addButton((btn) =>
          btn
            .setButtonText(this.isSigningIn ? "Waiting for browser..." : "Sign in with Google")
            .setCta()
            .setDisabled(this.isSigningIn)
            .onClick(async () => {
              await this.plugin.flushPendingSave();
              const idCheck = validateGoogleClientId(this.plugin.settings.googleClientId);
              if (!idCheck.valid) {
                new Notice(idCheck.message ?? "Enter your Google OAuth Client ID first.", 8000);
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
              this.isSigningIn = true;
              this.display();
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
                await this.plugin.saveSettings();
                new Notice("Connected to Google Drive!");
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                new Notice(`Google sign-in failed: ${formatErrorWithHint(msg)}`, 10000);
              } finally {
                this.isSigningIn = false;
                this.display();
              }
            })
        );
    }

    new Setting(containerEl)
      .setName(Platform.isDesktopApp ? "Manual authorization fallback" : "Direct browser sign-in")
      .setDesc(
        "Step 1: Tap Open sign-in link (or Copy link into Safari). Step 2: After approving, copy the redirected http://127.0.0.1/?code=... URL from Safari's address bar and paste it below."
      )
      .addButton((btn) =>
        btn.setButtonText("Open sign-in link").onClick(() => {
          // Synchronous navigation inside tap handler so iOS WKWebView never blocks window.open!
          const idCheck = validateGoogleClientId(this.plugin.settings.googleClientId);
          if (!idCheck.valid) {
            new Notice(idCheck.message ?? "Enter your Google OAuth Client ID first.", 8000);
            return;
          }
          void this.plugin.flushPendingSave();
          const url = buildGoogleAuthUrl(
            this.plugin.settings.googleClientId,
            DEFAULT_REDIRECT_URI,
            this.precomputedPkceChallenge || undefined
          );
          window.open(url, "_blank");
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Copy link").onClick(async () => {
          const idCheck = validateGoogleClientId(this.plugin.settings.googleClientId);
          if (!idCheck.valid) {
            new Notice(idCheck.message ?? "Enter your Google OAuth Client ID first.", 8000);
            return;
          }
          await this.plugin.flushPendingSave();
          if (!this.precomputedPkceChallenge) {
            await this.preparePkceReady();
          }
          const url = buildGoogleAuthUrl(
            this.plugin.settings.googleClientId,
            DEFAULT_REDIRECT_URI,
            this.precomputedPkceChallenge || undefined
          );
          try {
            await navigator.clipboard.writeText(url);
            new Notice("Sign-in URL copied! Open Safari and paste it into the address bar.");
          } catch (err) {
            new Notice(
              `Could not copy sign-in URL: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        })
      );

    new Setting(containerEl)
      .setName("Redirect URL or authorization code")
      .setDesc("Paste the full http://127.0.0.1/?code=... URL or the code itself.")
      .addText((text) =>
        text
          .setPlaceholder("http://127.0.0.1/?code=4/0A...")
          .setValue(this.authCodeInput)
          .onChange((val) => {
            this.authCodeInput = val.trim();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Connect").onClick(async () => {
          await this.plugin.flushPendingSave();
          if (!this.authCodeInput) {
            new Notice("Paste the redirected URL or authorization code first.");
            return;
          }
          try {
            const tokens = await exchangeGoogleAuthCode(
              this.plugin.settings.googleClientId,
              this.plugin.settings.googleClientSecret,
              this.authCodeInput,
              DEFAULT_REDIRECT_URI,
              this.plugin.settings.pendingPkceVerifier || undefined
            );
            await this.plugin.resetSyncState(false);
            this.plugin.settings.googleAccessToken = tokens.accessToken;
            if (tokens.refreshToken) {
              this.plugin.settings.googleRefreshToken = tokens.refreshToken;
            }
            this.plugin.settings.googleTokenExpiresAt = tokens.expiresAt;
            this.plugin.settings.pendingPkceVerifier = "";
            this.plugin.settings.pendingPkceChallenge = "";
            this.precomputedPkceChallenge = "";
            this.authCodeInput = "";
            await this.plugin.saveSettings();
            new Notice("Connected to Google Drive!");
            this.display();
          } catch (err) {
            new Notice(
              `Authorization failed: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        })
      );

    new Setting(containerEl)
      .setName("Remote root folder name")
      .setDesc("Folder path in Google Drive to store synced vaults (nested paths like Backups/Obsidian are supported).")
      .addText((text) => {
        this.bindValidatedBlur(text, (raw) => {
          const clean = raw.trim() || "OmniSync-Obsidian";
          this.plugin.settings.remoteRootFolderName = clean;
          return clean;
        });
        text
          .setValue(this.plugin.settings.remoteRootFolderName)
          .onChange((val) => {
            const clean = val.trim();
            if (clean) {
              this.plugin.settings.remoteRootFolderName = clean;
              this.plugin.saveSettingsDebounced();
            }
          });
      });

    new Setting(containerEl)
      .setName("Auto-sync interval (minutes)")
      .setDesc("Whole minutes between automatic syncs (minimum 1, or 0 to disable).")
      .addText((text) => {
        this.bindValidatedBlur(text, (raw) => {
          const trimmed = raw.trim();
          if (!trimmed) return String(this.plugin.settings.syncIntervalMinutes);
          const parsed = Number(trimmed);
          const safe =
            !Number.isFinite(parsed) || parsed <= 0 ? 0 : Math.max(1, Math.round(parsed));
          this.plugin.settings.syncIntervalMinutes = safe;
          return String(safe);
        });
        text
          .setValue(String(this.plugin.settings.syncIntervalMinutes))
          .onChange((val) => {
            const trimmed = val.trim();
            if (!trimmed) return;
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed) || parsed < 0) return;
            const safe = parsed === 0 ? 0 : Math.max(1, Math.round(parsed));
            this.plugin.settings.syncIntervalMinutes = safe;
            this.plugin.saveSettingsDebounced(500, true);
          });
      });

    new Setting(containerEl)
      .setName("Conflict resolution")
      .setDesc("Keep both preserves a .md conflict copy so offline edits are never lost.")
      .addDropdown((dd) =>
        dd
          .addOption("keep-both", "Keep both (recommended, zero data loss)")
          .addOption("newest-wins", "Newest modification time wins")
          .setValue(this.plugin.settings.conflictStrategy)
          .onChange(async (val) => {
            this.plugin.settings.conflictStrategy = val as "newest-wins" | "keep-both";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Maximum file size (MB)")
      .setDesc("Skip individual attachments larger than this limit to prevent mobile memory crashes (1–500 MB).")
      .addText((text) => {
        this.bindValidatedBlur(text, (raw) => {
          const trimmed = raw.trim();
          const parsed = Number(trimmed);
          const safe =
            !trimmed || !Number.isFinite(parsed) || parsed < 1
              ? this.plugin.settings.maxFileSizeMB || 50
              : Math.min(500, Math.round(parsed));
          this.plugin.settings.maxFileSizeMB = safe;
          return String(safe);
        });
        text
          .setValue(String(this.plugin.settings.maxFileSizeMB))
          .onChange((val) => {
            const trimmed = val.trim();
            if (!trimmed) return;
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed) || parsed < 1) return;
            this.plugin.settings.maxFileSizeMB = Math.min(500, Math.round(parsed));
            this.plugin.saveSettingsDebounced();
          });
      });

    new Setting(containerEl)
      .setName("Maximum deletions per sync")
      .setDesc("Safety limit blocking accidental mass-deletions in a single sync (set 0 for unlimited).")
      .addText((text) => {
        this.bindValidatedBlur(text, (raw) => {
          const trimmed = raw.trim();
          const parsed = Number(trimmed);
          const safe =
            !trimmed || !Number.isFinite(parsed) || parsed < 0
              ? this.plugin.settings.maxDeletionsPerSync ?? 50
              : Math.round(parsed);
          this.plugin.settings.maxDeletionsPerSync = safe;
          return String(safe);
        });
        text
          .setValue(String(this.plugin.settings.maxDeletionsPerSync))
          .onChange((val) => {
            const trimmed = val.trim();
            if (!trimmed) return;
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed) || parsed < 0) return;
            this.plugin.settings.maxDeletionsPerSync = Math.round(parsed);
            this.plugin.saveSettingsDebounced();
          });
      });

    new Setting(containerEl)
      .setName("Sync empty folders")
      .setDesc("Sync newly created empty folders across devices.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncEmptyFolders).onChange(async (val) => {
          this.plugin.settings.syncEmptyFolders = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sync after editing delay (seconds)")
      .setDesc("Automatically sync X seconds after editing a note (minimum 5s, or 0 to disable).")
      .addText((text) => {
        this.bindValidatedBlur(text, (raw) => {
          const trimmed = raw.trim();
          if (!trimmed) return String(this.plugin.settings.syncOnEditDelaySeconds);
          const parsed = Number(trimmed);
          const safe =
            !Number.isFinite(parsed) || parsed <= 0 ? 0 : Math.max(5, Math.round(parsed));
          this.plugin.settings.syncOnEditDelaySeconds = safe;
          return String(safe);
        });
        text
          .setValue(String(this.plugin.settings.syncOnEditDelaySeconds))
          .onChange((val) => {
            const trimmed = val.trim();
            if (!trimmed) return;
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed) || parsed < 0) return;
            this.plugin.settings.syncOnEditDelaySeconds =
              parsed === 0 ? 0 : Math.max(5, Math.round(parsed));
            this.plugin.saveSettingsDebounced();
          });
      });

    new Setting(containerEl)
      .setName("Incremental Google Drive sync")
      .setDesc("Uses Google Drive Changes API for faster background syncs (with automatic daily full scan).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.useIncrementalDriveSync).onChange(async (val) => {
          this.plugin.settings.useIncrementalDriveSync = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Excluded folders and patterns")
      .setDesc("One path or glob pattern per line (e.g. Videos/, *.mp4, Archive/**).")
      .addButton((btn) =>
        btn.setButtonText("Pick plugins").onClick(() => {
          this.plugin.openPluginExclusionModal(() => this.display());
        })
      )
      .addTextArea((area) => {
        area.inputEl.rows = 3;
        area.inputEl.addEventListener("blur", () => {
          void this.plugin.flushPendingSave();
        });
        area
          .setPlaceholder("Videos/\n*.mp4\nTemp/**")
          .setValue((this.plugin.settings.excludedPaths ?? []).join("\n"))
          .onChange((val) => {
            this.plugin.settings.excludedPaths = val
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean);
            this.plugin.saveSettingsDebounced();
          });
      });

    // --- Section 2: Config & Plugins Sync ---
    new Setting(containerEl).setName("Plugins, themes, and configuration sync").setHeading();

    new Setting(containerEl)
      .setName("Sync community plugins")
      .setDesc("Syncs full plugin code (main.js, manifest.json, styles.css) and plugin data.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncPlugins).onChange(async (val) => {
          this.plugin.settings.syncPlugins = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sync themes")
      .setDesc("Syncs installed community themes.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncThemes).onChange(async (val) => {
          this.plugin.settings.syncThemes = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sync CSS snippets")
      .setDesc("Syncs custom CSS snippets.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncSnippets).onChange(async (val) => {
          this.plugin.settings.syncSnippets = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sync app settings and hotkeys")
      .setDesc("Syncs core preferences, appearance, hotkeys, and enabled plugin lists (excludes workspace layout).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncAppSettings).onChange(async (val) => {
          this.plugin.settings.syncAppSettings = val;
          await this.plugin.saveSettings();
        })
      );

    // --- Section 3: E2EE ---
    new Setting(containerEl).setName("End-to-end encryption").setHeading();

    new Setting(containerEl)
      .setName("Enable end-to-end encryption (AES-256-GCM)")
      .setDesc(
        "Encrypts all files locally before upload (and automatically encrypts existing remote files on next sync). Use the exact same password on every device."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.encryptionEnabled).onChange(async (val) => {
          if (val && !this.plugin.settings.encryptionPassword.trim()) {
            new Notice("Enter an encryption password below before syncing.");
          }
          this.plugin.settings.encryptionEnabled = val;
          await this.plugin.saveSettings();
        })
      );

    let passwordInputEl: HTMLInputElement | null = null;
    new Setting(containerEl)
      .setName("Encryption password")
      .setDesc("Tap Show to verify your passphrase matches across devices.")
      .addText((text) => {
        passwordInputEl = text.inputEl;
        text.inputEl.type = "password";
        this.bindBlurFlush(text);
        text
          .setPlaceholder("Enter a strong passphrase")
          .setValue(this.plugin.settings.encryptionPassword)
          .onChange((val) => {
            this.plugin.settings.encryptionPassword = val.trim();
            this.plugin.saveSettingsDebounced();
          });
      })
      .addButton((btn) =>
        btn
          .setButtonText("Show")
          .onClick(() => {
            if (!passwordInputEl) return;
            const reveal = passwordInputEl.type === "password";
            passwordInputEl.type = reveal ? "text" : "password";
            btn.setButtonText(reveal ? "Hide" : "Show");
          })
      );

    // --- Section 4: Desktop Git Backup ---
    new Setting(containerEl).setName("Desktop Git backup").setHeading();

    if (!Platform.isDesktopApp) {
      containerEl.createEl("p", {
        text: "Git auto-backup runs on Desktop (Windows, macOS, Linux) so mobile and desktop never create conflicting Git commits.",
      });
    } else {
      new Setting(containerEl)
        .setName("Enable automatic Git backup")
        .setDesc("Automatically commits and pushes vault changes to your Git repository.")
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.gitBackupEnabled).onChange(async (val) => {
            this.plugin.settings.gitBackupEnabled = val;
            await this.plugin.saveSettings();
            this.plugin.restartTimers();
          })
        );

      new Setting(containerEl)
        .setName("Auto-backup interval (minutes)")
        .setDesc("Whole minutes between automatic Git commits (minimum 1, or 0 to disable).")
        .addText((text) => {
          this.bindValidatedBlur(text, (raw) => {
            const trimmed = raw.trim();
            if (!trimmed) return String(this.plugin.settings.gitAutoCommitIntervalMinutes);
            const parsed = Number(trimmed);
            const safe =
              !Number.isFinite(parsed) || parsed <= 0 ? 0 : Math.max(1, Math.round(parsed));
            this.plugin.settings.gitAutoCommitIntervalMinutes = safe;
            return String(safe);
          });
          text
            .setValue(String(this.plugin.settings.gitAutoCommitIntervalMinutes))
            .onChange((val) => {
              const trimmed = val.trim();
              if (!trimmed) return;
              const parsed = Number(trimmed);
              if (!Number.isFinite(parsed) || parsed < 0) return;
              const safe = parsed === 0 ? 0 : Math.max(1, Math.round(parsed));
              this.plugin.settings.gitAutoCommitIntervalMinutes = safe;
              this.plugin.saveSettingsDebounced(500, true);
            });
        });

      new Setting(containerEl)
        .setName("Auto-push to remote")
        .setDesc("Pulls with rebase and pushes to your Git remote when configured.")
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.gitAutoPush).onChange(async (val) => {
            this.plugin.settings.gitAutoPush = val;
            await this.plugin.saveSettings();
          })
        );

      new Setting(containerEl)
        .setName("Git repository URL")
        .setDesc("Paste your private GitHub/GitLab repo URL, then click Setup Git (no terminal needed).")
        .addText((text) => {
          this.bindBlurFlush(text);
          text
            .setPlaceholder("https://github.com/username/obsidian-backup.git")
            .setValue(this.plugin.settings.gitRemoteUrl)
            .onChange((val) => {
              this.plugin.settings.gitRemoteUrl = val.trim();
              this.plugin.saveSettingsDebounced();
            });
        })
        .addButton((btn) =>
          btn
            .setButtonText("Setup Git")
            .setCta()
            .onClick(async () => {
              await this.plugin.setupGitInVault(this.plugin.settings.gitRemoteUrl);
            })
        );

      new Setting(containerEl)
        .setName("Run Git backup now")
        .addButton((btn) =>
          btn.setButtonText("Backup now").onClick(async () => {
            await this.plugin.triggerGitBackup(true);
          })
        );
    }
  }
}
