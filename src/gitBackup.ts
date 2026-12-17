import { Platform } from "obsidian";
import type { OmniSyncSettings } from "./types";
import { CANONICAL_CONFIG_DIR, normalizePathNFC } from "./vaultScanner";

const GIT_TIMEOUT_MS = 300_000; // 5 minutes for large initial pushes on slow connections
const GIT_MAX_BUFFER = 32 * 1024 * 1024; // 32 MB

export function buildSafeGitignoreEntries(
  configDir = CANONICAL_CONFIG_DIR,
  ownPluginFolder = "omnisync"
): string[] {
  const cfg = normalizePathNFC(configDir) || CANONICAL_CONFIG_DIR;
  const cleanPlugin = normalizePathNFC(ownPluginFolder).split("/").pop() || "omnisync";

  const dirs = new Set<string>([CANONICAL_CONFIG_DIR, cfg]);
  const plugins = new Set<string>(["omnisync", cleanPlugin]);

  const entries: string[] = [];
  for (const d of dirs) {
    entries.push(
      `${d}/workspace.json`,
      `${d}/workspace-mobile.json`,
      `${d}/cache/`,
      `${d}/omnisync-backups/`
    );
    for (const p of plugins) {
      entries.push(
        `${d}/plugins/${p}/data.json`,
        `${d}/plugins/${p}/sync-index.json`
      );
    }
  }
  entries.push(".trash/", ".DS_Store", "Thumbs.db", "desktop.ini");
  return [...new Set(entries)];
}

export function buildSecretPathsToUntrack(
  configDir = CANONICAL_CONFIG_DIR,
  ownPluginFolder = "omnisync"
): string[] {
  const cfg = normalizePathNFC(configDir) || CANONICAL_CONFIG_DIR;
  const cleanPlugin = normalizePathNFC(ownPluginFolder).split("/").pop() || "omnisync";
  const dirs = new Set<string>([CANONICAL_CONFIG_DIR, cfg]);
  const plugins = new Set<string>(["omnisync", cleanPlugin]);

  const secretFiles: string[] = [];
  for (const d of dirs) {
    for (const p of plugins) {
      secretFiles.push(
        `${d}/plugins/${p}/data.json`,
        `${d}/plugins/${p}/sync-index.json`
      );
    }
  }
  return secretFiles;
}

function loadDesktopBuiltin<T>(moduleName: string): T {
  const req = (window as unknown as { require?: (id: string) => unknown }).require;
  if (typeof req !== "function") {
    throw new Error(`Node module "${moduleName}" is only available on Obsidian Desktop.`);
  }
  return req(moduleName) as T;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const proc = loadDesktopBuiltin<typeof import("process")>("process");
  const env: NodeJS.ProcessEnv = {
    ...(proc.env ?? {}),
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
  if (!env.GIT_SSH_COMMAND) {
    env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  if (proc.platform !== "win32") {
    const extraPaths = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
    const current = (env.PATH ?? "").split(":").filter(Boolean);
    for (const p of extraPaths) {
      if (!current.includes(p)) current.push(p);
    }
    env.PATH = current.join(":");
  }
  return env;
}

function runGit(
  cwd: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  if (!Platform.isDesktopApp) {
    return Promise.reject(new Error("Git backup is only available on Desktop."));
  }
  const { execFile } = loadDesktopBuiltin<typeof import("child_process")>("child_process");
  const env = buildGitEnv();
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
        } else {
          resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        }
      }
    );
  });
}

export async function ensureSafeGitignore(
  vaultBasePath: string,
  configDir = CANONICAL_CONFIG_DIR,
  ownPluginFolder = "omnisync"
): Promise<void> {
  if (!Platform.isDesktopApp) return;
  const fs = loadDesktopBuiltin<typeof import("fs")>("fs");
  const path = loadDesktopBuiltin<typeof import("path")>("path");

  const requiredLines = buildSafeGitignoreEntries(configDir, ownPluginFolder);
  const gitignorePath = path.join(vaultBasePath, ".gitignore");
  let existing = "";
  if (fs.existsSync(gitignorePath)) {
    existing = fs.readFileSync(gitignorePath, "utf8");
  }
  const existingLines = new Set(
    existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
  );
  const missing = requiredLines.filter((line) => !existingLines.has(line));
  if (missing.length > 0) {
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    const header = existing.includes("# OmniSync safe ignores")
      ? ""
      : "# OmniSync safe ignores\n";
    fs.writeFileSync(
      gitignorePath,
      `${existing}${prefix}${header}${missing.join("\n")}\n`,
      "utf8"
    );
  }
}

async function ensureRepoConfigAndIdentity(vaultBasePath: string): Promise<void> {
  const proc = loadDesktopBuiltin<typeof import("process")>("process");
  if (proc.platform === "win32") {
    // Prevent Windows 260-character path limit errors on nested plugin/conflict files
    await runGit(vaultBasePath, ["config", "core.longpaths", "true"]).catch(() => undefined);
  }

  const hasName = await runGit(vaultBasePath, ["config", "user.name"])
    .then((r) => Boolean(r.stdout))
    .catch(() => false);
  if (!hasName) {
    await runGit(vaultBasePath, ["config", "user.name", "OmniSync Backup"]);
  }

  const hasEmail = await runGit(vaultBasePath, ["config", "user.email"])
    .then((r) => Boolean(r.stdout))
    .catch(() => false);
  if (!hasEmail) {
    await runGit(vaultBasePath, ["config", "user.email", "omnisync@local"]);
  }
}

/**
 * Initializes Git in the vault folder and configures the `origin` remote directly from Obsidian UI
 * (no PowerShell or terminal required).
 */
export async function initializeGitRepository(
  vaultBasePath: string,
  remoteUrl: string,
  configDir = CANONICAL_CONFIG_DIR,
  ownPluginFolder = "omnisync"
): Promise<string> {
  if (!Platform.isDesktopApp) {
    throw new Error("Git setup is only available on Desktop.");
  }
  const fs = loadDesktopBuiltin<typeof import("fs")>("fs");
  const path = loadDesktopBuiltin<typeof import("path")>("path");
  const gitDir = path.join(vaultBasePath, ".git");

  if (!fs.existsSync(gitDir)) {
    try {
      await runGit(vaultBasePath, ["init", "-b", "main"]);
    } catch {
      await runGit(vaultBasePath, ["init"]);
    }
  }

  await ensureRepoConfigAndIdentity(vaultBasePath);
  await ensureSafeGitignore(vaultBasePath, configDir, ownPluginFolder);

  const cleanRemote = remoteUrl.trim();
  if (cleanRemote) {
    const remotesRes = await runGit(vaultBasePath, ["remote"]);
    const remotes = remotesRes.stdout
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter(Boolean);
    if (remotes.includes("origin")) {
      await runGit(vaultBasePath, ["remote", "set-url", "origin", cleanRemote]);
    } else {
      await runGit(vaultBasePath, ["remote", "add", "origin", cleanRemote]);
    }
  }

  return cleanRemote
    ? "Git initialized and connected to remote repository."
    : "Git initialized locally.";
}

export async function runGitBackup(
  vaultBasePath: string,
  settings: OmniSyncSettings,
  configDir = CANONICAL_CONFIG_DIR,
  ownPluginFolder = "omnisync"
): Promise<{ committed: boolean; pushed: boolean; message: string }> {
  if (!Platform.isDesktopApp) {
    return { committed: false, pushed: false, message: "Skipped (mobile device)." };
  }

  const fs = loadDesktopBuiltin<typeof import("fs")>("fs");
  const path = loadDesktopBuiltin<typeof import("path")>("path");
  const gitDir = path.join(vaultBasePath, ".git");
  if (!fs.existsSync(gitDir)) {
    return {
      committed: false,
      pushed: false,
      message: "Git not initialized in this vault yet (run `git init` first).",
    };
  }

  // Check for leftover .git/index.lock from an external Git client or hard crash
  const indexLockPath = path.join(gitDir, "index.lock");
  if (fs.existsSync(indexLockPath)) {
    const stat = fs.statSync(indexLockPath);
    const ageMin = Math.round((Date.now() - stat.mtimeMs) / 60_000);
    throw new Error(
      `Git index is locked (.git/index.lock exists, age ${ageMin}m). If no other Git process is running, delete .git/index.lock and retry.`
    );
  }

  await ensureRepoConfigAndIdentity(vaultBasePath);
  await ensureSafeGitignore(vaultBasePath, configDir, ownPluginFolder);

  // Untrack any secret files that may have been staged/committed prior to .gitignore update
  const secretsToUntrack = buildSecretPathsToUntrack(configDir, ownPluginFolder);
  await runGit(vaultBasePath, [
    "rm",
    "--cached",
    "--ignore-unmatch",
    "--quiet",
    "--",
    ...secretsToUntrack,
  ]).catch(() => undefined);

  const status = await runGit(vaultBasePath, ["status", "--porcelain"]);
  let committed = false;
  let skippedEmbeddedRepos = 0;

  if (status.stdout) {
    await runGit(vaultBasePath, ["add", "-A"]);

    // Prevent broken 160000 gitlinks when community plugins/folders contain nested .git directories without .gitmodules
    const gitmodulesPath = path.join(vaultBasePath, ".gitmodules");
    const gitmodulesText = fs.existsSync(gitmodulesPath)
      ? fs.readFileSync(gitmodulesPath, "utf8")
      : "";
    const cachedRaw = await runGit(vaultBasePath, ["diff", "--cached", "--raw", "-z"]).catch(
      () => ({ stdout: "", stderr: "" })
    );
    if (cachedRaw.stdout) {
      const tokens = cachedRaw.stdout.split("\0").filter(Boolean);
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const meta = tokens[i];
        const stagedPath = tokens[i + 1];
        if (
          meta.includes(" 160000 ") &&
          stagedPath &&
          !gitmodulesText.includes(stagedPath)
        ) {
          await runGit(vaultBasePath, ["reset", "-q", "HEAD", "--", stagedPath]).catch(
            () => undefined
          );
          skippedEmbeddedRepos++;
        }
      }
    }

    const postAddStatus = await runGit(vaultBasePath, ["status", "--porcelain", "--untracked-files=no"]);
    if (postAddStatus.stdout) {
      const now = new Date().toISOString().replace("T", " ").slice(0, 19);
      const template = settings.gitCommitMessageTemplate || "OmniSync backup: {{date}}";
      const commitMsg =
        template.replace(/\{\{date\}\}/g, now).trim() || `OmniSync backup: ${now}`;
      await runGit(vaultBasePath, ["commit", "-m", commitMsg]);
      committed = true;
    }
  }

  const embeddedNote =
    skippedEmbeddedRepos > 0
      ? ` (skipped ${skippedEmbeddedRepos} nested .git repo(s))`
      : "";

  if (!settings.gitAutoPush) {
    return {
      committed,
      pushed: false,
      message: (committed ? "Committed locally." : "No changes to back up.") + embeddedNote,
    };
  }

  const remotesRes = await runGit(vaultBasePath, ["remote"]);
  const remotes = remotesRes.stdout
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (remotes.length === 0) {
    return {
      committed,
      pushed: false,
      message: committed
        ? "Committed locally (add a Git remote to enable push)."
        : "No changes to back up.",
    };
  }

  // Ensure repository is on an active named branch (not detached HEAD) before pushing
  const branchName = await runGit(vaultBasePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    .then((r) => r.stdout)
    .catch(() => "");
  if (!branchName) {
    return {
      committed,
      pushed: false,
      message: committed
        ? "Committed locally (repository is in detached HEAD state; checkout a branch to push)."
        : "Repository is in detached HEAD state; checkout a branch to push.",
    };
  }

  const primaryRemote = remotes.includes("origin") ? "origin" : remotes[0];
  const hasUpstream = await runGit(vaultBasePath, [
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    "@{u}",
  ])
    .then(() => true)
    .catch(() => false);

  if (hasUpstream) {
    try {
      await runGit(vaultBasePath, ["pull", "--rebase", "--autostash"]);
    } catch (pullErr) {
      await runGit(vaultBasePath, ["rebase", "--abort"]).catch(() => undefined);
      throw new Error(
        `Git pull --rebase encountered a conflict (aborted cleanly): ${
          pullErr instanceof Error ? pullErr.message : String(pullErr)
        }`
      );
    }

    const aheadCount = await runGit(vaultBasePath, ["rev-list", "--count", "@{u}..HEAD"])
      .then((r) => Number(r.stdout) || 0)
      .catch(() => (committed ? 1 : 0));

    if (aheadCount === 0) {
      return {
        committed,
        pushed: false,
        message: "Up to date with Git remote.",
      };
    }

    try {
      await runGit(vaultBasePath, ["push"]);
    } catch (pushErr) {
      const prefix = committed ? "Committed locally, but Git push failed: " : "Git push failed: ";
      throw new Error(prefix + (pushErr instanceof Error ? pushErr.message : String(pushErr)));
    }
    return {
      committed,
      pushed: true,
      message:
        (committed
          ? "Committed and pushed to Git remote."
          : "Pushed pending commits to Git remote.") + embeddedNote,
    };
  }

  // First push on a branch with no upstream tracking configured yet
  const hasCommits = await runGit(vaultBasePath, ["rev-parse", "--verify", "HEAD"])
    .then(() => true)
    .catch(() => false);
  if (!hasCommits) {
    return { committed: false, pushed: false, message: "No commits to push yet." };
  }

  // If the remote repository already has a branch with the same name (e.g., initialized with README.md), rebase onto it first
  await runGit(vaultBasePath, ["fetch", primaryRemote]).catch(() => undefined);
  const remoteBranchExists = await runGit(vaultBasePath, [
    "rev-parse",
    "--verify",
    `refs/remotes/${primaryRemote}/${branchName}`,
  ])
    .then(() => true)
    .catch(() => false);

  if (remoteBranchExists) {
    try {
      await runGit(vaultBasePath, [
        "merge",
        "--allow-unrelated-histories",
        "--no-edit",
        `${primaryRemote}/${branchName}`,
      ]);
    } catch (mergeErr) {
      await runGit(vaultBasePath, ["merge", "--abort"]).catch(() => undefined);
      throw new Error(
        `Initial Git merge with remote "${primaryRemote}/${branchName}" conflicted (aborted cleanly): ${
          mergeErr instanceof Error ? mergeErr.message : String(mergeErr)
        }`
      );
    }
  }

  await runGit(vaultBasePath, ["push", "-u", primaryRemote, branchName]);
  return {
    committed,
    pushed: true,
    message: `Pushed and linked upstream branch "${branchName}" to "${primaryRemote}".`,
  };
}
