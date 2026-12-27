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
