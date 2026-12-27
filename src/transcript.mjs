// Transcript producer: deterministic, no LLM. Appends one message to the instance's own transcript file.
//   <live folder>/YYYY/MM/DD/<writer>/<conversation>.md   (the local day of the message; one writer per file; append only)
// The digest moves a finished day to the archive (the transcripts folder, same sub-path). Replays and block ids look at both.
// Without a conversation (older callers) the file is <writer>.md directly under the day.
// Each message is a Markdown quote block followed by a block id, so a digest can cite it: [[...#^id]].
//   > **Lumen → DMJ - 2026-11-16T07:15:00-06:00** optional subject
//   > body line
//
//   ^lumen--dmj-20261116t071500-0600
// The subject is a cue for search, never shown to the user. Times are local with their UTC offset.
import { claim, ignoreProblem } from "./claim.mjs";
import fs from "node:fs";
import path from "node:path";
import { currentMap, DEFAULT_MAP } from "./vault-map.mjs";

export const MAX_BODY = 64 * 1024;
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(Z|[+-]\d{2}:\d{2})$/;
const CONVERSATION_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEADER_RE = /^> \*\*(.+?) [-\u2010-\u2015\u2212] (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))\*\*(?: (.+))?$/;

export const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const oneLine = (s) => typeof s === "string" && s.trim() && !/[\r\n]/.test(s) && !s.includes("*");

export function parseTs(ts) {
  const m = TS_RE.exec(ts ?? "");
  if (!m) throw new Error(`timestamp must be local time with a UTC offset, e.g. 2026-11-16T07:15:00-06:00 (got ${JSON.stringify(ts)})`);
  const [, y, mo, d, h, mi, s, off] = m;
  const utc = new Date(ts);
  if (Number.isNaN(utc.getTime()) || +h > 23 || +mi > 59 || +s > 59) throw new Error(`invalid timestamp ${ts}`);
  return { y, mo, d, h, mi, s, off, utc };
}

// Obsidian block ids allow letters, digits and hyphens only. Negative offsets keep their hyphen; positive use "p", UTC "z".
// With the sender's full agent id (`fromId`, e.g. hive-nanotest-lumen) the id is `<fromId>-<recipient>-<time>`; without one it is the older
// `<sender>--<recipient>-<time>`.
export function blockId({ from, fromId, to, ts }) {
  const t = parseTs(ts);
  const off = t.off === "Z" ? "z" : (t.off[0] === "-" ? "-" : "p") + t.off.slice(1).replace(":", "");
  const who = fromId ? slug(fromId) + (to ? "-" + slug(to) : "") : slug(from) + (to ? "--" + slug(to) : "");
  if (!who) throw new Error("sender name has no usable characters");
  return `${who}-${t.y}${t.mo}${t.d}t${t.h}${t.mi}${t.s}${off}`.replace(/--+(?=\d)/, "-");
}

export const DEFAULT_TRANSCRIPTS_DIR = DEFAULT_MAP.transcripts;
export const DEFAULT_LIVE_DIR = DEFAULT_MAP.live;
/** A vault-relative directory name: no leading slash, no `..`, no empty or odd segments. */
export function checkTranscriptsDir(dir) {
  if (typeof dir !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*(\/[A-Za-z0-9][A-Za-z0-9 ._-]*)*$/.test(dir) || dir.split("/").some((p) => p === "..")) {
    throw new Error(`transcripts directory ${JSON.stringify(dir)} must be a plain relative path inside the vault`);
  }
  return dir;
}
export function transcriptPath(instance, ts, dir = DEFAULT_LIVE_DIR, conversation) {
  const t = parseTs(ts);   // the local calendar day, as written in the timestamp (no conversion)
  const day = `${checkTranscriptsDir(dir)}/${t.y}/${t.mo}/${t.d}`;
  if (conversation == null) return `${day}/${instance}.md`;
  if (!CONVERSATION_RE.test(conversation)) throw new Error("conversation must be lowercase letters, digits and hyphens");
  return `${day}/${instance}/${conversation}.md`;
}

const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const withId = (name, id) => (id ? `${name} (${id})` : name);

export function renderBlock({ from, fromId, to, toId, ts, subject, body, id }) {
  const head = `> **${withId(from, fromId)}${to ? ` → ${withId(to, toId)}` : ""} - ${ts}**${subject ? ` ${subject}` : ""}`;
  const lines = body.split("\n").map((l) => (l ? `> ${l}` : ">"));
  return `${head}\n${lines.join("\n")}\n\n^${id}\n`;
}

export function parseTranscript(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks = [], problems = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith(">")) { i++; continue; }
    const start = i, quote = [];
    while (i < lines.length && lines[i].startsWith(">")) quote.push(lines[i++]);
    const h = HEADER_RE.exec(quote[0]);
    let j = i; while (j < lines.length && !lines[j].trim()) j++;
    const idm = /^\^([A-Za-z0-9-]+)$/.exec(lines[j] ?? "");
    if (!h) { problems.push(`line ${start + 1}: quote block without a header`); continue; }
    if (!idm) { problems.push(`line ${start + 1}: block has no id`); continue; }
    const [, who, ts, subject] = h;
    const [fromRaw, toRaw] = who.split(/ [\u2192\u2794] /);
    const split = (raw) => {
      const m = raw === undefined ? null : /^(.*\S) \(([a-z0-9][a-z0-9-]{0,63})\)$/.exec(raw);
      return m ? [m[1], m[2]] : [raw, undefined];
    };
    const [from, fromId] = split(fromRaw), [to, toId] = split(toRaw);
    blocks.push({ id: idm[1], from, fromId, to, toId, ts, subject, body: quote.slice(1).map((l) => l.replace(/^> ?/, "")).join("\n"), line: start + 1 });
    i = j + 1;
  }
  return { blocks, problems };
}

// Append one message. Returns {status: "appended"|"duplicate", id, path}. Never rewrites earlier content.
export function appendMessage(vaultRoot, msg, opts = {}) {
  const { instance, from, to, ts, subject, fromId, toId, conversation } = msg;
  for (const [k, v] of [["fromId", fromId], ["toId", toId]]) if (v != null && !AGENT_ID_RE.test(v)) throw new Error(`${k} must be a lowercase agent id (letters, digits, hyphens)`);
  if (!INSTANCE_RE.test(instance ?? "")) throw new Error("instance (writer id) must be lowercase letters, digits and hyphens");
  if (!oneLine(from)) throw new Error("from must be a single-line name without asterisks");
  if (to != null && !oneLine(to)) throw new Error("to must be a single-line name without asterisks");
  if (subject != null && subject !== "" && !oneLine(subject)) throw new Error("subject must be a single line without asterisks");
  if (/ → | - \d{4}-/.test(from) || (to && / → /.test(to))) throw new Error("name contains a separator used by the record format");
  const body = typeof msg.body === "string" ? msg.body.replace(/\r\n/g, "\n").replace(/\s+$/, "") : "";
  if (!body.trim()) throw new Error("body is empty");
  if (Buffer.byteLength(body) > MAX_BODY) throw new Error(`body exceeds ${MAX_BODY} bytes`);

  const map = currentMap();
  const rel = transcriptPath(instance, ts, opts.dir ?? map.live, conversation);
  const archiveRel = transcriptPath(instance, ts, opts.archiveDir ?? map.transcripts, conversation);
  const abs = path.join(vaultRoot, rel);
  const base = blockId({ from, fromId, to, ts });
  const fields = { from, fromId: fromId || undefined, to: to || undefined, toId: toId || undefined, ts, subject: subject || undefined, body };
  const existing = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  const archive = path.join(vaultRoot, archiveRel), sealed = fs.existsSync(archive) ? fs.readFileSync(archive, "utf8") : "";
  const taken = new Map([sealed, existing ?? ""].flatMap((text) => parseTranscript(text).blocks.map((b) => [b.id, { ...b, path: text === sealed ? archiveRel : rel }])));
  let id = base;
  for (let n = 2; taken.has(id); n++) {
    const b = taken.get(id);
    if (b.from === from && (b.fromId ?? undefined) === fields.fromId && (b.to ?? undefined) === fields.to && (b.toId ?? undefined) === fields.toId && b.ts === ts && (b.subject ?? undefined) === fields.subject && b.body === body) return { status: "duplicate", id, path: b.path };
    id = `${base}-${n}`;
  }
  const block = renderBlock({ ...fields, id });
  // A writer folder made here is digested here; an existing one keeps whatever it says. No marker is made on a machine that would sync it.
  if (conversation != null && !fs.existsSync(path.dirname(abs)) && !ignoreProblem(vaultRoot)) claim(path.dirname(abs));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let prefix = "";
  if (existing === null) {
    const t = parseTs(ts), day = `${t.y}-${t.mo}-${t.d}`;
    prefix = `---\nkind: transcript\ninstance: ${instance}\n${conversation ? `conversation: ${conversation}\n` : ""}day: ${day}\n---\n\n`;
  } else if (!existing.endsWith("\n")) prefix = "\n\n";   // a torn final write: end it, then a blank line
  else if (!existing.endsWith("\n\n")) prefix = "\n";
  fs.appendFileSync(abs, prefix + block + "\n");           // one write; O_APPEND
  return { status: "appended", id, path: rel };
}
