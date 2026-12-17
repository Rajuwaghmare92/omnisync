# OmniSync for Obsidian

**OmniSync** is an open-source (MIT) all-in-one sync and backup plugin for [Obsidian](https://obsidian.md). It syncs your notes, community plugins, themes, CSS snippets, and settings across **Windows, macOS, Linux, iOS, and Android** using your own Google Drive account—with optional **AES-256-GCM End-to-End Encryption (E2EE)** and automatic **Desktop Git backup**.

---

## Features

- **Cross-Platform Google Drive Sync (Windows, macOS, Linux, iOS, Android):** Uses Obsidian's native `requestUrl` and atomic `multipart/related` uploads—no third-party sync servers required.
- **Full `.obsidian` Configuration Sync:** Syncs community plugins (including `main.js`, `manifest.json`, `styles.css`, and plugin `data.json`), themes, CSS snippets, hotkeys, and core app settings.
  - Supports overridden mobile config folders (e.g., `.obsidian-mobile`) by mapping them transparently to `.obsidian`.
  - Automatically excludes conflict-prone and secret files (`workspace.json`, `workspace-mobile.json`, `omnisync/data.json`, `omnisync/sync-index.json`).
- **Optional End-to-End Encryption (AES-256-GCM + PBKDF2-SHA256):** Encrypts files locally before uploading to Google Drive via the built-in Web Crypto API. Turning E2EE on later automatically re-encrypts existing remote files on the next sync.
- **Data-Loss Protection:**
  - Defaults to **Keep both** conflict resolution (preserving `.md` extensions so conflict copies stay visible in Obsidian).
  - Uses SHA-256 content verification (catches fast sub-second edits) and Unicode NFC path normalization across Apple/Windows/Linux filesystems.
  - Remote deletions move files to Google Drive's 30-day **Trash** (`trashed: true`), and local deletions move files to Obsidian's `.trash/`.
  - Configurable mass-deletion safety guard and max attachment size limit (prevents mobile WebView memory crashes).
- **Desktop Git Auto-Backup (Windows, macOS, Linux):** Automatically maintains a safe `.gitignore` (never committing OAuth tokens or E2EE passwords), untracks accidentally staged secrets, commits changes, and pulls/pushes to your Git remote.
- **Fast Mobile Pairing:** Copy an `OMNISYNC1:...` setup bundle from Desktop and import it on iPhone/iPad/Android in one paste (your E2EE password is excluded from the bundle for security).

---

## Network & Privacy Disclosure

OmniSync operates directly between your device and the services you configure:
1. **Google OAuth2 & Google Drive API v3** (`accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`): Used only to authenticate your own Google Cloud OAuth Desktop app client and store/sync your vault files in your Google Drive using the narrow `https://www.googleapis.com/auth/drive.file` scope (OmniSync only accesses files and folders it creates).
2. **Local Git CLI (Desktop only):** Invokes the `git` executable installed on your computer to commit and push to the Git remote you configured.

OmniSync collects **zero telemetry**, **zero analytics**, and connects to **zero third-party relay servers**.

---

## Setup Guide

### 1. Create Your Free Google Cloud OAuth Client
1. Open [Google Cloud Console](https://console.cloud.google.com/) and create (or select) a project.
2. Enable the **Google Drive API** under **APIs & Services → Library**.
3. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External**, fill in your app name (e.g., `OmniSync`) and email, and add yourself as a **Test user** (or publish to **In production** so refresh tokens don't expire after 7 days).
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Desktop app**
   - Copy the generated **Client ID** and **Client Secret**.

### 2. Connect on Desktop (Windows / macOS / Linux)
1. Open **Obsidian → Settings → OmniSync**.
2. Paste your **Google OAuth Client ID** and **Client Secret**.
3. Click **Sign in with Google** (opens your browser and connects automatically via `127.0.0.1`).
4. *(Recommended)* Enable **End-to-end encryption (AES-256-GCM)** and set a strong passphrase.
5. Enable **Enable automatic Google Drive sync**, then click **Sync now**.

### 3. Connect on iOS / Android
1. Create a vault on your phone with the **exact same vault name** as on Desktop.
2. On your connected Desktop, open **Settings → OmniSync → Copy setup bundle**.
3. On your phone, open **Settings → OmniSync → Import setup bundle**, paste the `OMNISYNC1:...` string, and tap **Import**.
4. If E2EE is enabled, enter the exact same **Encryption password**.
5. Tap **Sync now**. Once plugins/themes finish downloading, force-close and reopen Obsidian so they load.

*(Alternatively, tap **Open sign-in link** in OmniSync settings on mobile, approve in Safari/Chrome, and paste the redirected `http://127.0.0.1/?code=...` URL back into OmniSync.)*

### 4. Enable Automatic Git Backup (Desktop Only)
1. Initialize Git in your vault (`git init`) and add your private GitHub/GitLab remote (`git remote add origin <url>`).
2. In **Settings → OmniSync → Desktop Git backup**, turn on **Enable automatic Git backup** and **Auto-push to remote**.

---

## Development & Building from Source

```bash
npm install
npm test
npm run build
```

Production build outputs `main.js`. Copy `main.js`, `manifest.json`, and `styles.css` into `<your-vault>/.obsidian/plugins/omnisync/`.

---

## License

Released under the [MIT License](LICENSE).
