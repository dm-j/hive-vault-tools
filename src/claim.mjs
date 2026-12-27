// Which machine digests a transcript folder. With the vault synced between machines, a marker file that Syncthing ignores says "this one".
// Only its presence counts; the text is for whoever finds it.
import fs from "node:fs";
import path from "node:path";

export const MARKER = "DIGEST-ON-THIS-MACHINE.txt";
const TEXT = `This marker means: the transcripts in this folder are digested (and moved to the archive) by THIS machine.

Only the file's presence matters, not what it says. A machine without it leaves this folder alone.

IMPORTANT: Syncthing must not copy it to other machines, or they would all digest the same transcripts.
Add this line to the vault's .stignore on EVERY machine (.stignore is not synced):

    (?d)${MARKER}

To move the job to another machine: delete this file here (in the live and the archive folder of that day),
then run "digest claim" there.
`;

export const isClaimed = (dir) => fs.existsSync(path.join(dir, MARKER));

/** Put the marker in a folder. Returns true if it was not already there. */
export function claim(dir) {
  fs.mkdirSync(dir, { recursive: true });
  try { fs.writeFileSync(path.join(dir, MARKER), TEXT, { flag: "wx" }); return true; } catch (e) { if (e.code === "EEXIST") return false; throw e; }
}

export const IGNORE_LINE = `(?d)${MARKER}`;

/** Does this ignore file (with anything it #includes) ignore the marker everywhere? Syncthing takes the first pattern that matches, so the line must come before any "!" exception. */
function ignores(file, seen = new Set()) {
  if (seen.has(file)) return null;
  seen.add(file);
  let text; try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#include ")) {
      const found = ignores(path.resolve(path.dirname(file), line.slice(9).trim()), seen);
      if (found !== null) return found;
    } else if (line.startsWith("!")) return false;
    else if (line.replace(/^(\(\?[di]\))+/, "") === MARKER) return true;
  }
  return null;
}

/** null when it is safe to claim and digest; otherwise what is wrong and what to do about it. */
export function ignoreProblem(root) {
  if (ignores(path.join(root, ".stignore")) === true) return null;
  return `Digests are stopped on this machine: the vault's .stignore does not ignore ${MARKER}, so Syncthing could copy the marker and two machines would digest the same transcripts. `
    + `Add this line to ${path.join(root, ".stignore")} (above any line starting with "!") on every machine, even one that does not sync: ${IGNORE_LINE}. `
    + `Then run "digest claim" on the one machine that should digest the folders written meanwhile.`;
}
