// Vault history: a git repo whose git-dir lives OUTSIDE the synced vault.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function git(vaultRoot, gitDir, args) {
  const r = spawnSync("git", [`--git-dir=${gitDir}`, `--work-tree=${vaultRoot}`, "-c", "user.name=Hive Vault Manager", "-c", "user.email=vault-manager@hive.invalid", "-c", "core.quotepath=off", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout;
}

export function ensureRepo(vaultRoot, gitDir) {
  if (!fs.existsSync(path.join(gitDir, "HEAD"))) {
    fs.mkdirSync(gitDir, { recursive: true });
    git(vaultRoot, gitDir, ["init", "-q", "-b", "main"]);
    fs.mkdirSync(path.join(gitDir, "info"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "info", "exclude"), [".syncthing.*", "*.tmp", ".stfolder", ".stversions/", ".obsidian/", ""].join("\n"));
  }
}

export function commitAll(vaultRoot, gitDir, message) {
  ensureRepo(vaultRoot, gitDir);
  git(vaultRoot, gitDir, ["add", "-A"]);
  const st = git(vaultRoot, gitDir, ["status", "--porcelain"]);
  if (!st.trim()) return null;
  git(vaultRoot, gitDir, ["commit", "-q", "-m", message]);
  return git(vaultRoot, gitDir, ["rev-parse", "--short", "HEAD"]).trim();
}

export const headFiles = (vaultRoot, gitDir) => git(vaultRoot, gitDir, ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").filter(Boolean);

// Committed versions of one file, newest first (text), for finding a common ancestor. Empty if never committed.
export function fileVersions(vaultRoot, gitDir, rel, limit = 15) {
  const r = spawnSync("git", [`--git-dir=${gitDir}`, `--work-tree=${vaultRoot}`, "log", `-n${limit}`, "--format=%H", "--", rel], { encoding: "utf8" });
  if (r.status !== 0) return [];
  const out = [];
  for (const h of r.stdout.split("\n").filter(Boolean)) {
    const v = spawnSync("git", [`--git-dir=${gitDir}`, `--work-tree=${vaultRoot}`, "show", `${h}:${rel}`], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    if (v.status === 0) out.push({ commit: h.slice(0, 10), text: v.stdout });
  }
  return out;
}
