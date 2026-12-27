// The roles map: where each kind of vault content lives, as per-deployment data (docs/digest-pipeline.md section 2).
// Nothing else should hardcode a folder name. The map is declared once per deployment (hive-infra renders it to a file outside
// the vault and outside any agent-writable place) and loaded read-only; with no file the default is the v0 layout.
import fs from "node:fs";

/** The v0 layout. */
export const DEFAULT_MAP = Object.freeze({
  inbox: "00-Inbox",
  live: "Journal/Live",                 // today's transcripts, searchable until the digest seals them
  transcripts: "Journal/Transcripts",   // the archive of digested days: not indexed, not cited
  daily: "Journal/Digests/Daily",
  weekly: "Journal/Digests/Weekly",
  monthly: "Journal/Digests/Monthly",
  quarterly: "Journal/Digests/Quarterly",
  yearly: "Journal/Digests/Yearly",
  threads: "Journal/Threads",           // per-conversation settings and running summaries: nothing here reads, searches or cites them
  originals: "Originals",
  knowledge: "Knowledge",
  entities: "Knowledge/Entities",
  registry: "Registry",
  archive: "Knowledge/_Archive",
});

export const ROLES = Object.freeze(Object.keys(DEFAULT_MAP));
// These hold evidence or state with their own ownership rules: no other role may sit inside them or contain them.
const ISOLATED = new Set(["inbox", "live", "transcripts", "threads", "originals", "registry"]);
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9 ._-]{0,119}$/;

/** A vault-relative folder: plain segments, no leading or trailing slash, no `..`, no dot-names, no trailing dot or space. */
export function checkFolder(role, p) {
  if (typeof p !== "string" || !p) throw new Error(`vault map: ${role} must be a folder path`);
  const segs = p.split("/");
  for (const s of segs) {
    if (!SEGMENT_RE.test(s) || s === ".." || s === "." || /[. ]$/.test(s)) throw new Error(`vault map: ${role} ${JSON.stringify(p)} has an unacceptable segment ${JSON.stringify(s)}`);
  }
  if (p.length > 200) throw new Error(`vault map: ${role} path is too long`);
  return p;
}

const fold = (s) => s.normalize("NFC").toLowerCase();
const within = (inner, outer) => inner === outer || inner.startsWith(outer + "/");

/** Merge declared roles over the defaults and check the whole map. Returns a frozen {role: folder}. */
export function buildMap(declared = {}) {
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) throw new Error("vault map must be an object of role: folder");
  for (const k of Object.keys(declared)) if (!ROLES.includes(k)) throw new Error(`vault map: unknown role ${JSON.stringify(k)} (roles: ${ROLES.join(", ")})`);
  const map = { ...DEFAULT_MAP, ...declared };
  for (const r of ROLES) checkFolder(r, map[r]);
  const folded = Object.fromEntries(ROLES.map((r) => [r, fold(map[r])]));
  for (let i = 0; i < ROLES.length; i++) {
    for (let j = i + 1; j < ROLES.length; j++) {
      const a = ROLES[i], b = ROLES[j];
      if (folded[a] === folded[b]) throw new Error(`vault map: ${a} and ${b} name the same folder`);
      if ((ISOLATED.has(a) || ISOLATED.has(b)) && (within(folded[a], folded[b]) || within(folded[b], folded[a]))) {
        throw new Error(`vault map: ${a} (${map[a]}) and ${b} (${map[b]}) overlap, and one of them must stand alone`);
      }
    }
  }
  return Object.freeze(map);
}

/** Load the map file if one is given and present; no file (or no path) means the default. A file that exists but is bad is an error. */
export function loadMap(file) {
  if (!file) return buildMap();
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code === "ENOENT") return buildMap();
    throw e;
  }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`vault map ${file} is not valid JSON`); }
  return buildMap(j.roles ?? j);
}

/** The map for this process: VAULT_MAP (a file path) if set. */
export function currentMap() {
  return loadMap(process.env.VAULT_MAP);
}

/** True when a vault-relative path is inside the role's folder. */
export function inRole(map, role, rel) {
  return within(rel.normalize("NFC"), map[role]);
}

/** Glob patterns (with trailing `/**`) and prefixes (with trailing slash) that other code uses for ignore lists. */
export const globOf = (map, role) => `${map[role]}/**`;
export const prefixOf = (map, role) => `${map[role]}/`;

/** Roles whose content is a record of what happened (a citation target), not synthesis. */
export const EVIDENCE_ROLES = Object.freeze(["originals", "live", "transcripts", "daily", "weekly", "monthly", "quarterly", "yearly"]);
export const isEvidencePath = (map, rel) => EVIDENCE_ROLES.some((r) => inRole(map, r, rel));
