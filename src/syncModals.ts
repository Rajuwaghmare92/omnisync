import { App, Modal, Notice, Setting } from "obsidian";
import QRCode from "qrcode";
import type { SyncLogEntry, SyncSummary } from "./types";

export class SyncPreviewModal extends Modal {
  constructor(
    app: App,
    private summary: SyncSummary,
    private onProceedSync: () => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "Sync preview (dry run)" });
    contentEl.createEl("p", {
      text: `Planned: ↑ ${this.summary.uploaded} upload(s), ↓ ${this.summary.downloaded} download(s), ✕ ${this.summary.deletedLocal} local trash, ✕ ${this.summary.deletedRemote} Drive trash, ⚠ ${this.summary.conflicts} conflict(s).`,
    });

    if (this.summary.errors.length > 0) {
      const errEl = contentEl.createDiv({ cls: "omnisync-modal-errors" });
      errEl.createEl("strong", { text: "Warnings / blocked items:" });
      for (const err of this.summary.errors) {
        errEl.createEl("div", { text: `• ${err}` });
      }
    }

    if (this.summary.actions.length === 0) {
      contentEl.createEl("p", { text: "Your vault is already up to date with Google Drive." });
    } else {
      const listEl = contentEl.createDiv({ cls: "omnisync-modal-list" });
      const labels: Record<string, string> = {
        upload: "↑ Upload",
        download: "↓ Download",
        "delete-local": "✕ Trash local",
        "delete-remote": "✕ Trash remote",
        conflict: "⚠ Conflict",
      };
      for (const item of this.summary.actions.slice(0, 200)) {
        const row = listEl.createDiv({ cls: "omnisync-modal-row" });
        row.createSpan({ text: labels[item.action] ?? item.action, cls: "omnisync-badge" });
        row.createSpan({ text: item.path });
      }
      if (this.summary.actions.length > 200) {
        listEl.createEl("p", {
          text: `...and ${this.summary.actions.length - 200} more item(s).`,
        });
      }
    }

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Close").onClick(() => {
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Run sync now")
          .setCta()
          .onClick(async () => {
            this.close();
            await this.onProceedSync();
          })
      );
  }
}

export class SyncHistoryModal extends Modal {
  constructor(app: App, private history: SyncLogEntry[]) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "Recent sync activity" });

    if (this.history.length === 0) {
      contentEl.createEl("p", { text: "No sync runs recorded in this session yet." });
    } else {
      const listEl = contentEl.createDiv({ cls: "omnisync-modal-list" });
      for (const entry of this.history) {
        const card = listEl.createDiv({ cls: "omnisync-history-card" });
        const timeStr = new Date(entry.timestamp).toLocaleString();
        const modeTag = entry.incrementalUsed ? "Incremental" : "Full scan";
        card.createEl("div", {
          text: `${timeStr} (${modeTag}) — ↑${entry.uploaded} ↓${entry.downloaded} ✕${
            entry.deletedLocal + entry.deletedRemote
          } ⚠${entry.conflicts}`,
          cls: "omnisync-history-title",
        });

        if (entry.conflictPaths.length > 0) {
          card.createEl("div", {
            text: `Conflict backups: ${entry.conflictPaths.join(", ")}`,
            cls: "omnisync-status-warn",
          });
        }
        if (entry.errors.length > 0) {
          card.createEl("div", {
            text: `Errors (${entry.errors.length}): ${entry.errors[0]}`,
            cls: "omnisync-status-warn",
          });
        }
        for (const act of entry.actions.slice(0, 15)) {
          card.createEl("div", {
            text: `  ${act.action}: ${act.path}`,
            cls: "omnisync-history-item",
          });
        }
        if (entry.actions.length > 15) {
          card.createEl("div", {
            text: `  ...and ${entry.actions.length - 15} more file(s)`,
            cls: "omnisync-history-item",
          });
        }
      }
    }

    new Setting(contentEl).addButton((btn) =>
      btn.setButtonText("Close").onClick(() => this.close())
    );
  }
}

export class QrPairingModal extends Modal {
  constructor(
    app: App,
    private bundleText: string,
    private pinProtected: boolean
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "Pair another device" });
    contentEl.createEl("p", {
      text: this.pinProtected
        ? "Scan this QR code or copy the PIN-protected OMNISYNC2 bundle to your phone/tablet."
        : "Scan this QR code or copy the OMNISYNC1 setup bundle to your phone/tablet. (Your E2EE password is excluded for security.)",
    });

    const qrBox = contentEl.createDiv({ cls: "omnisync-qr-box" });
    void QRCode.toCanvas(
      this.bundleText,
      { width: 240, margin: 2 },
      (err, canvas) => {
        if (err || !canvas) {
          qrBox.setText("Could not render QR code; use Copy setup bundle below.");
          return;
        }
        qrBox.appendChild(canvas);
      }
    );

    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText("Copy setup bundle")
          .setCta()
          .onClick(async () => {
            await navigator.clipboard.writeText(this.bundleText);
            new Notice("Setup bundle copied to clipboard.");
          })
      )
      .addButton((btn) => btn.setButtonText("Close").onClick(() => this.close()));
  }
}
