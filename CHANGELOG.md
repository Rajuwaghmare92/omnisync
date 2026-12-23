# Changelog

All notable changes to **Omni GitDrive Sync** (`omni-gitdrive-sync`) are documented here.

## [1.1.0] - 2026-12-23
### Added
- **Guided 3-step Setup Wizard** (optional—opens via **Setup wizard** button or Command Palette; never interrupts existing users on update).
- **In-app Google OAuth credential validator** checking Client ID (`*.apps.googleusercontent.com`), whitespace, and Client Secret (`GOCSPX-...`) format before launching sign-in.
- **Quick Plugin Exclusion Picker** (**Pick plugins** button under *Excluded folders and patterns*) with checkboxes for installed plugins (reuses existing `excludedPaths` format with zero schema changes).
- **Visual OAuth checklist** on the showcase homepage (`docs/index.html`) highlighting Drive API, *In production* (no 7-day expiry), and *Desktop app* credential type.
- Unit tests for credential validation and safe plugin exclusion toggling.

## [1.0.13] - 2026-12-21
### Fixed
- Prevented OmniSync from overwriting, downgrading, or deleting its own plugin files (`manifest.json`, `main.js`, `styles.css`) during Google Drive sync after an Obsidian plugin update.
- Added regression test verifying OmniSync's own folder is excluded under current, legacy, and custom folder names while all other plugins continue syncing.

## [1.0.12] - 2026-12-21
### Added
- `CHANGELOG.md` for clear per-version release notes.
- **Releases** link in the plugin showcase homepage footer.

### Improved
- Hardened secret redaction in diagnostic reports (`client_secret`, `refresh_token`, `access_token`, and OAuth Client ID patterns).
- Added `noopener,noreferrer` to external **Setup guide** link.

## [1.0.11] - 2026-12-21
### Added
- **Copy diagnostics** button at the top of Settings (copies a safe, redacted status report—zero tokens or note contents).
- **Actionable error hints** appended to sync, preview, Google sign-in, and Git setup errors.
- **Setup guide** button beside Google OAuth Client ID.
- **First-sync safety hint** recommending **Preview** before syncing a newly connected device.
- **Troubleshooting FAQ** in `README.md` and the showcase homepage.

## [1.0.10] - 2026-12-21
### Changed
- Moved **Support & feedback** (`qa.rajuofficial@gmail.com`) to the top of the Settings tab for faster visibility.

## [1.0.9] - 2026-12-19
### Added
- Support contact (`qa.rajuofficial@gmail.com`) and freelance app/plugin development info in `README.md`, showcase page, and Settings tab.
