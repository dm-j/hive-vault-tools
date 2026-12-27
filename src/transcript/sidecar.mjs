// Transcript sidecar: turns NanoClaw session mailboxes into the vault's transcript files. Deterministic, no model, no network.
//
// It READS each enabled agent group's session databases (inbound.db: messages_in, destinations; outbound.db: messages_out)
// read-only, and APPENDS one record per message through the transcript producer (src/transcript.mjs), which is idempotent on
// identical content and never rewrites earlier text. What is recorded is the agent's own conversation, whoever it is with:
//   a human's message          > **DMJ - <local time>**                (no recipient)
//   the agent's message        > **Lumen → DMJ - <local time>**
//   agent-to-agent traffic     > **Dispatcher → Lumen - <local time>**  (both names)
// One file per conversation: <transcripts>/YYYY/MM/DD/<writer>/<conversation>.md. A conversation is a messaging group (channel type +
// platform id), named by the deployment (cfg.conversations) or else derived (`telegram-12345`); agent-to-agent traffic is
// `agent-<peer>`. A conversation is RECORDED only if the deployment declares record:true, or its channel type is in cfg.recordChannels
// (default: the CLI and agent-to-agent). Everything else is skipped and its cursor advances: declaring a conversation later does not
// reach back, so nobody's earlier messages are recorded after the fact. (Group status is not visible from the session databases, so
// "DMs recorded" is done by hive-infra declaring the DMs it finds; groups and channels are never recorded unless declared.)
// NOT recorded: tool calls, system rows, scheduled-task prompts, cross-session echoes (copies of other sessions' text, which
// would be recorded twice), attachments (only text), briefings (derived content; see docs/vault-conventions-v0.md section 13b,
// requirement 2: they must be marked derived before they are ever written, which this sidecar does not yet do).
// Nothing here logs message text: counts and ids only.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { appendMessage, checkTranscriptsDir, DEFAULT_LIVE_DIR, DEFAULT_TRANSCRIPTS_DIR, slug } from "../transcript.mjs";

const DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WRITER_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BATCH = 500;
const CONVERSATION_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const DEFAULT_RECORD_CHANNELS = ["cli", "agent"];
const CHAT_KINDS = new Set(["chat", "chat-sdk"]);

/** Local time with a UTC offset, as the transcript format requires: 2026-11-18T22:15:08-06:00. */
export function localIso(utcIso, timeZone) {
  const t = new Date(utcIso);
  if (Number.isNaN(t.getTime())) throw new Error(`bad timestamp ${JSON.stringify(utcIso)}`);
  const whole = Math.floor(t.getTime() / 1000) * 1000;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(whole)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offMin = Math.round((asUtc - whole) / 60000);
  const sign = offMin < 0 ? "-" : "+";
  const a = Math.abs(offMin);
  const off = offMin === 0 && timeZone === "UTC" ? "Z" : `${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${off}`;
}

/** A name that the record format accepts: one line, no asterisks, no separators. Falls back when nothing usable remains. */
export function cleanName(raw, fallback) {
  const s = String(raw ?? "").replace(/[\r\n*]+/g, " ").replace(/ → /g, " > ").replace(/ - (?=\d{4}-)/g, " ").replace(/\s+/g, " ").trim();
  return s || fallback;
}

function parse(content) {
  try {
    const c = JSON.parse(content);
    return c && typeof c === "object" ? c : {};
  } catch {
    return {};
  }
}
/** The optional subject: a 2 to 5 word label the agent (or an email-like channel) attaches, kept only as a search cue. One line, no asterisks, short. */
const subjectOf = (c) => {
  const s = cleanName(typeof c.subject === "string" ? c.subject : "", "");
  return s ? s.slice(0, 100).trim() : undefined;
};
const textOf = (c) => String(c.text ?? c.message ?? c.prompt ?? "").trim();

/** The full id of another agent in this deployment: `<idPrefix>-<its name>` (server and deployment user are shared). Absent without a prefix. */
const peerId = (ctx, name) => (ctx.idPrefix && slug(name) ? `${ctx.idPrefix}-${slug(name)}` : undefined);

/** The conversation a row belongs to: {name, record}. `peer` is the other agent's name for agent traffic. */
export function conversationOf({ channelType, platformId, peer }, cfg) {
  if (channelType === "agent") {
    const name = `agent-${slug(peer ?? platformId ?? "unknown") || "unknown"}`.slice(0, 80).replace(/-+$/, "");
    return { name, record: declaredFor(cfg, channelType, platformId, name) };
  }
  const hit = (cfg.conversations ?? []).find((c) => c.channel === channelType && c.platformId === platformId);
  if (hit) return { name: hit.name, record: hit.record === true };
  let name = slug(`${channelType ?? "unknown"}-${platformId ?? "unknown"}`) || "unknown";
  if (name.length > 80) name = `${name.slice(0, 70).replace(/-+$/, "")}-${crypto.createHash("sha256").update(`${channelType}|${platformId}`).digest("hex").slice(0, 8)}`;
  return { name, record: (cfg.recordChannels ?? DEFAULT_RECORD_CHANNELS).includes(channelType) };
}
const declaredFor = (cfg, channelType, platformId, name) => {
  const hit = (cfg.conversations ?? []).find((c) => c.channel === channelType && c.platformId === platformId);
  return hit ? hit.record === true : (cfg.recordChannels ?? DEFAULT_RECORD_CHANNELS).includes(channelType);
};

/** One inbound row as a record, or null when it is not conversation. */
export function inboundRecord(row, ctx) {
  if (!CHAT_KINDS.has(row.kind) || row.channel_type === "session-echo") return null;
  const c = parse(row.content);
  const body = textOf(c);
  if (!body) return null;
  const name = (n) => ctx.names[n] ?? n;
  if (row.channel_type === "agent") {
    const dest = ctx.destinations.find((d) => d.agent_group_id && d.agent_group_id === row.platform_id);
    const from = cleanName(name(dest?.display_name ?? c.sender), "Agent");
    return { from, fromId: peerId(ctx, from), to: ctx.agentName, toId: ctx.agentId, ts: row.timestamp, body, subject: subjectOf(c), conv: { channelType: "agent", platformId: row.platform_id, peer: from } };
  }
  const sender = c.sender || c.author?.fullName || c.author?.userName || "Unknown";
  return { from: cleanName(name(sender), "Unknown"), ts: row.timestamp, body, subject: subjectOf(c), conv: { channelType: row.channel_type, platformId: row.platform_id } };
}

/** One outbound row as a record, or null. */
export function outboundRecord(row, ctx) {
  if (!CHAT_KINDS.has(row.kind)) return null;
  const c = parse(row.content);
  const body = textOf(c);
  if (!body) return null;
  const dest = ctx.destinations.find((d) => (d.agent_group_id ? d.agent_group_id === row.platform_id : d.channel_type === row.channel_type && d.platform_id === row.platform_id));
  const label = dest?.display_name ?? dest?.name ?? row.channel_type;
  const to = label ? cleanName(ctx.names[label] ?? label, undefined) : undefined;
  return { from: ctx.agentName, fromId: ctx.agentId, to, toId: to && dest?.agent_group_id ? peerId(ctx, to) : undefined, ts: row.timestamp, body, subject: subjectOf(c), conv: dest?.agent_group_id ? { channelType: "agent", platformId: row.platform_id, peer: to } : { channelType: row.channel_type, platformId: row.platform_id } };
}

function openRo(file) {
  return new DatabaseSync(file, { readOnly: true, timeout: 2000 });
}

function isRegularFile(p) {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
}

function safeSubdirs(parent) {
  let names;
  try { names = fs.readdirSync(parent); } catch { return []; }
  return names.filter((n) => DIR_RE.test(n) && (() => { try { return fs.lstatSync(path.join(parent, n)).isDirectory(); } catch { return false; } })());
}

/**
 * Record what is new in one session. `cursor` is {in, out}: the last seq already recorded from each database. Returns the new
 * cursor and counts. A record the producer refuses (an invalid name, an empty body) is skipped and counted, not retried forever;
 * an I/O failure throws and leaves the cursor where it was, so nothing is lost.
 */
export function syncSession({ sessionDir, group, cfg, cursor }) {
  const inFile = path.join(sessionDir, "inbound.db");
  const outFile = path.join(sessionDir, "outbound.db");
  const result = { cursor: { in: cursor?.in ?? 0, out: cursor?.out ?? 0 }, appended: 0, duplicate: 0, skipped: 0, unrecorded: 0 };
  if (!isRegularFile(inFile) || !isRegularFile(outFile)) return result;

  let destinations = [];
  let inRows = [];
  let outRows = [];
  const dbIn = openRo(inFile);
  try {
    try { destinations = dbIn.prepare("select name, display_name, type, channel_type, platform_id, agent_group_id from destinations").all(); } catch { /* none yet */ }
    inRows = dbIn.prepare("select id, seq, kind, timestamp, channel_type, platform_id, content from messages_in where seq > ? order by seq limit ?").all(result.cursor.in, BATCH);
  } finally { dbIn.close(); }
  const dbOut = openRo(outFile);
  try {
    outRows = dbOut.prepare("select id, seq, kind, timestamp, channel_type, platform_id, content from messages_out where seq > ? order by seq limit ?").all(result.cursor.out, BATCH);
  } finally { dbOut.close(); }

  const ctx = { agentName: cleanName(group.agentName, "Agent"), agentId: group.writer, idPrefix: cfg.idPrefix, names: cfg.names ?? {}, destinations };
  const items = [
    ...inRows.map((r) => ({ side: "in", seq: r.seq, ts: r.timestamp, rec: inboundRecord(r, ctx) })),
    ...outRows.map((r) => ({ side: "out", seq: r.seq, ts: r.timestamp, rec: outboundRecord(r, ctx) })),
  ].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));

  for (const it of items) {
    const conv = it.rec ? conversationOf(it.rec.conv, cfg) : null;
    if (it.rec && !conv.record) result.unrecorded++;               // not declared for recording: never written, and the cursor moves on
    else if (it.rec) {
      let r;
      try {
        const { conv: _c, ...fields } = it.rec;
        r = appendMessage(cfg.vaultRoot, { instance: group.writer, conversation: conv.name, ...fields, ts: localIso(it.rec.ts, cfg.timezone) }, { dir: cfg.liveDir, archiveDir: cfg.transcriptsDir });
      } catch (e) {
        if (e && typeof e.code === "string") throw e;           // EACCES, ENOSPC, EROFS: stop, retry the whole batch later
        result.skipped++;                                        // the record itself is not acceptable: do not retry it forever
        r = null;
      }
      if (r?.status === "appended") result.appended++;
      else if (r?.status === "duplicate") result.duplicate++;
    }
    if (it.side === "in") result.cursor.in = Math.max(result.cursor.in, it.seq);
    else result.cursor.out = Math.max(result.cursor.out, it.seq);
  }
  // A full batch means there may be more; the caller polls again at once.
  result.more = inRows.length === BATCH || outRows.length === BATCH;
  return result;
}

/** All sessions of all enabled groups, once. State is {sessions: {"<group>/<session>": {in, out}}}. */
export function syncAll(cfg, state) {
  const totals = { groups: 0, sessions: 0, appended: 0, duplicate: 0, skipped: 0, unrecorded: 0, errors: 0, more: false, lastError: null };
  for (const group of cfg.groups) {
    const groupDir = path.join(cfg.sessionsDir, group.id);
    if (!DIR_RE.test(group.id) || !fs.existsSync(groupDir)) continue;
    totals.groups++;
    for (const sid of safeSubdirs(groupDir)) {
      const key = `${group.id}/${sid}`;
      try {
        const r = syncSession({ sessionDir: path.join(groupDir, sid), group, cfg, cursor: state.sessions[key] });
        state.sessions[key] = r.cursor;
        totals.sessions++;
        totals.appended += r.appended;
        totals.duplicate += r.duplicate;
        totals.skipped += r.skipped;
        totals.unrecorded += r.unrecorded;
        totals.more ||= !!r.more;
      } catch (e) {
        totals.errors++;
        totals.lastError = `${key}: ${e && e.code ? e.code : "error"}`;   // never the message text
      }
    }
  }
  return totals;
}

export function validateConfig(raw) {
  const cfg = { ...raw };
  for (const k of ["sessionsDir", "vaultRoot", "stateDir"]) if (typeof cfg[k] !== "string" || !path.isAbsolute(cfg[k])) throw new Error(`config.${k} must be an absolute path`);
  try { new Intl.DateTimeFormat("en", { timeZone: cfg.timezone }); } catch { throw new Error(`config.timezone ${JSON.stringify(cfg.timezone)} is not an IANA time zone`); }
  if (!Array.isArray(cfg.groups) || cfg.groups.length === 0) throw new Error("config.groups must list at least one group");
  const seen = new Set();
  for (const g of cfg.groups) {
    if (!g || !DIR_RE.test(g.id ?? "")) throw new Error(`group id ${JSON.stringify(g?.id)} is not a plain name`);
    if (!WRITER_RE.test(g.writer ?? "")) throw new Error(`writer id ${JSON.stringify(g.writer)} must be lowercase letters, digits and hyphens`);
    if (typeof g.agentName !== "string" || !cleanName(g.agentName, "")) throw new Error(`group ${g.id}: agentName is required`);
    if (seen.has(g.writer)) throw new Error(`writer id ${g.writer} is used twice: one writer per transcript file`);
    seen.add(g.writer);
  }
  if (cfg.idPrefix != null && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(cfg.idPrefix)) throw new Error("config.idPrefix must be lowercase letters, digits and hyphens (server and deployment user)");
  cfg.transcriptsDir = checkTranscriptsDir(cfg.transcriptsDir ?? DEFAULT_TRANSCRIPTS_DIR);   // the archive of digested days
  cfg.liveDir = checkTranscriptsDir(cfg.liveDir ?? DEFAULT_LIVE_DIR);                        // where records are written
  if (cfg.recordChannels != null && (!Array.isArray(cfg.recordChannels) || cfg.recordChannels.some((c) => typeof c !== "string" || !c))) throw new Error("config.recordChannels must be a list of channel type names");
  const convs = cfg.conversations ?? [];
  if (!Array.isArray(convs)) throw new Error("config.conversations must be a list");
  const names = new Set(), keys = new Set();
  for (const c of convs) {
    if (!c || typeof c.channel !== "string" || !c.channel || typeof c.platformId !== "string" || !c.platformId) throw new Error("each conversation needs channel and platformId");
    if (!CONVERSATION_RE.test(c.name ?? "")) throw new Error(`conversation name ${JSON.stringify(c.name)} must be lowercase letters, digits and hyphens`);
    if (typeof c.record !== "boolean") throw new Error(`conversation ${c.name}: record must be true or false`);
    if (names.has(c.name)) throw new Error(`conversation name ${c.name} is used twice`);
    if (keys.has(`${c.channel}|${c.platformId}`)) throw new Error(`conversation ${c.channel}/${c.platformId} is declared twice`);
    names.add(c.name); keys.add(`${c.channel}|${c.platformId}`);
  }
  cfg.conversations = convs;
  cfg.names = cfg.names && typeof cfg.names === "object" ? cfg.names : {};
  cfg.pollMs = Number.isInteger(cfg.pollMs) && cfg.pollMs >= 500 ? cfg.pollMs : 5000;
  return cfg;
}

/** What the cursors are about: the record format (v3: one file per conversation; v2 added agent ids in headers and block ids), where records go and under which writer ids. If it changes, everything is recorded again. */
export function targetOf(cfg) {
  return `v3|${cfg.transcriptsDir}|${cfg.idPrefix ?? ""}|${cfg.groups.map((g) => g.writer).sort().join(",")}`;
}

/**
 * Re-read the config file when it has changed since `prev.mtimeMs`, so a new agent or conversation declared by an apply is picked up without a
 * restart. Returns {cfg, mtimeMs, changed, error}. A file that cannot be read or fails validation NEVER replaces a working config: the old one
 * is kept and `error` says why (message only, never file content).
 */
export function reloadConfig(configPath, prev) {
  let st;
  try { st = fs.statSync(configPath); } catch (e) { return { cfg: prev.cfg, mtimeMs: prev.mtimeMs, changed: false, error: `stat: ${e.code ?? "error"}` }; }
  if (st.mtimeMs === prev.mtimeMs) return { cfg: prev.cfg, mtimeMs: prev.mtimeMs, changed: false };
  try {
    const cfg = validateConfig(JSON.parse(fs.readFileSync(configPath, "utf8")));
    return { cfg, mtimeMs: st.mtimeMs, changed: true };
  } catch (e) {
    return { cfg: prev.cfg, mtimeMs: st.mtimeMs, changed: false, error: e.message };   // mtime moves on, so a bad file is reported once, not every pass
  }
}

export function loadState(file, target) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (s && s.version === 1 && s.sessions && typeof s.sessions === "object" && (target === undefined || s.target === target)) return s;
  } catch { /* first run, or unreadable: start over; the producer is idempotent, so this only costs time */ }
  return { version: 1, target, sessions: {} };
}

export function saveState(file, state) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
