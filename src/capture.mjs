// What arrives in a chat, into this instance's inbox, without the agent doing anything. Watched folders belong to an agent's container, so nothing
// in them is trusted: no links are followed, in the folder or to it. Two kinds:
//   capture  a runtime's attachment cache (Hermes: data/cache/images and documents): each new file is COPIED. What was there when capture was first
//            switched on is left alone.
//   outbox   where the agent's own tools leave notes and files for the inbox: each file is MOVED.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { currentMap } from "./vault-map.mjs";
import { isConflictName } from "./manager/maintenance.mjs";

const MAX_BYTES = 25 * 1024 * 1024, SETTLE_MS = 15e3, MARKER = ".instance";
const ok = (n) => !n.startsWith(".") && !/\.(tmp|part)$/i.test(n) && !isConflictName(n);

/** Regular files under `dir` (no links), with their stat. A folder reached through a link is not read at all. */
function files(dir) {
  const top = path.resolve(dir);
  try { if (fs.realpathSync(top) !== top) return null; } catch { return null; }
  const out = [], walk = (d, depth) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (!ok(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); }
      else if (e.isFile()) { try { out.push({ path: p, name: e.name, st: fs.lstatSync(p) }); } catch { /* gone */ } }
    }
  };
  walk(top, 0);
  return out;
}

function read(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { const st = fs.fstatSync(fd); return st.isFile() && st.size <= MAX_BYTES ? fs.readFileSync(fd) : null; }
  finally { fs.closeSync(fd); }
}

function place(root, me, map, name, bytes) {
  const dir = path.join(root, map.inbox, me);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, MARKER))) fs.writeFileSync(path.join(dir, MARKER), `${me}\n`);
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length).replace(/[^\p{L}\p{N} _.-]+/gu, "-").slice(0, 80) || "file";
  let file = `${stem}${ext}`;
  for (let n = 2; fs.existsSync(path.join(dir, file)); n++) file = `${stem}-${n}${ext}`;
  const tmp = path.join(dir, `.${crypto.randomBytes(6).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, path.join(dir, file));
}

/** One pass. `state.captured` remembers what was already copied, by folder. Returns how many files went into the inbox. */
export function capture(root, me, { captureDirs = [], outboxDirs = [], state = {}, now = new Date(), map = currentMap() }) {
  let n = 0;
  for (const dir of outboxDirs) for (const f of files(dir) ?? []) {
    if (now - f.st.mtimeMs < SETTLE_MS) continue;
    const bytes = read(f.path);
    if (!bytes) continue;
    place(root, me, map, f.name, bytes);
    fs.rmSync(f.path, { force: true });
    n++;
  }
  state.captured ??= {};
  for (const dir of captureDirs) {
    const found = files(dir);
    if (!found) continue;                                           // not there yet: its first appearance is still "from the start"
    const first = !state.captured[dir], before = state.captured[dir] ?? {}, seen = {};
    for (const f of found) {
      const sig = `${f.st.size}:${Math.floor(f.st.mtimeMs)}`;
      if (first || before[f.path] === sig) { seen[f.path] = sig; continue; }
      if (now - f.st.mtimeMs < SETTLE_MS) continue;                 // still being written: next pass
      const bytes = read(f.path);
      if (bytes) { place(root, me, map, f.name, bytes); n++; }
      seen[f.path] = sig;
    }
    state.captured[dir] = seen;
  }
  return n;
}
