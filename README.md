# Omni GitDrive Sync for Obsidian

![Omni GitDrive Sync — Encrypted Google Drive & Git Sync for Obsidian](docs/omnisync-showcase.jpg)

**Omni GitDrive Sync** (`omni-gitdrive-sync`) is an open-source (MIT) all-in-one sync and backup plugin for [Obsidian](https://obsidian.md). Sync notes, community plugins, themes, CSS snippets, and settings across **Windows, macOS, Linux, iOS, and Android** using your own Google Drive—with optional **AES-256-GCM End-to-End Encryption (E2EE)** and automatic **Desktop Git backup**.

> **[View Minimalist Showcase Page](https://rajuwaghmare92.github.io/omnisync/)**

---

## Core Features

- **Google Drive Sync (All 5 OSes):** Direct sync to your own Google Drive via atomic `multipart/related` uploads—no third-party sync servers.
- **Full `.obsidian` Sync:** Syncs plugins (`main.js`, `manifest.json`, `styles.css`, `data.json`), themes, CSS snippets, and app settings (supports `.obsidian-mobile`, excludes `workspace.json` and OmniSync secrets).
- **AES-256-GCM E2EE:** Encrypts files locally before upload via Web Crypto API. Keeps both `.md` copies on conflicts and moves deletions to Google Drive's 30-day Trash.
- **Desktop Git Auto-Backup:** Automatically maintains a safe `.gitignore` (excluding OAuth tokens and E2EE passwords), commits, and pushes to your Git remote.

---

## How to Use (Step by Step)

### Step 1 — Create a Free Google Drive OAuth Client
1. Open [Google Cloud Console](https://console.cloud.google.com/) and enable the **Google Drive API**.
2. Set up **OAuth consent screen** (**External**) and add your Google email as a test user (or publish to **In production** so tokens don't expire every 7 days).
3. Go to **Credentials → Create Credentials → OAuth client ID**, select **Desktop app**, and copy your **Client ID** and **Client Secret**.

### Step 2 — Connect on Desktop (Windows / macOS / Linux)
1. Install **Omni GitDrive Sync** (via Community Plugins or **BRAT**: `https://github.com/Rajuwaghmare92/omnisync`).
2. Open **Settings → Omni GitDrive Sync**, paste your **Client ID** and **Client Secret**, and click **Sign in with Google**.
3. *(Recommended)* Enable **End-to-end encryption (AES-256-GCM)** and enter a strong passphrase.
4. Enable **Enable automatic Google Drive sync** and click **Sync now**.

### Step 3 — Pair iPhone, iPad, or Android
1. Create a vault on your phone with the **exact same vault name** as on Desktop.
2. On Desktop, click **Copy setup bundle**; on Mobile, paste into **Import setup bundle** and tap **Import**.
3. Enter your exact E2EE passphrase, tap **Sync now**, then restart Obsidian so synced plugins and themes load.

### Step 4 — Enable Desktop Git Backup (Optional)
1. Initialize Git in your vault (`git init`) and add your private GitHub/GitLab remote (`git remote add origin <url>`).
2. In **Settings → Omni GitDrive Sync → Desktop Git backup**, turn on **Enable automatic Git backup** and **Auto-push to remote**.

---

## Privacy & Network Disclosure

- **Direct Connections Only:** Connects only to Google (`accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`) using the narrow `https://www.googleapis.com/auth/drive.file` scope (accesses only files OmniSync creates) and your local `git` CLI on Desktop.
- **Zero Telemetry:** No analytics, tracking, or external servers.

---

## Troubleshooting FAQ

- **Why does Google sign-in expire after 7 days (`invalid_grant`)?**
  In Google Cloud Console → **OAuth consent screen → Audience**, switch your app from **Testing** to **In production** (or reconnect when prompted).
- **How do I set up iPhone / iPad without creating a separate OAuth app?**
  Connect Desktop first, click **Copy bundle** (or **Show QR**), and paste/scan it into **Import setup bundle** on your phone using the **exact same vault name**.
- **What if I need to decrypt my Google Drive backups offline?**
  This repo includes a standalone offline decryptor (`scripts/decrypt-backup.mjs`)—your notes remain readable with your E2EE passphrase even without Obsidian.
- **Why isn't Git backup available on iPhone / Android?**
  Mobile OSes do not allow plugins to execute `git` CLI binaries. Mobile syncs to Google Drive, and Desktop automatically backs up those synced notes to Git.

---

## Build & Test

```bash
npm install
npm test
npm run build
```

---

## Support & Custom Development

- **Plugin Support & Feedback:** [qa.rajuofficial@gmail.com](mailto:qa.rajuofficial@gmail.com) or [GitHub Issues](https://github.com/Rajuwaghmare92/omnisync/issues)
- **Freelance App & Plugin Development:** Available for custom mobile apps, web apps, desktop tools, and Obsidian plugins. Reach out at [qa.rajuofficial@gmail.com](mailto:qa.rajuofficial@gmail.com).

Released under the [MIT License](LICENSE).
