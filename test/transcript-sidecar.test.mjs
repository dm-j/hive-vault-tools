import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { conversationOf, cleanName, localIso, syncAll, syncSession, validateConfig, loadState, saveState, targetOf } from "../src/transcript/sidecar.mjs";
import { parseTranscript } from "../src/transcript.mjs";

const IN_SCHEMA = `create table messages_in (id text primary key, seq integer unique, kind text not null, timestamp text not null, status text default 'pending',
  process_after text, recurrence text, series_id text, tries integer default 0, trigger integer not null default 1, platform_id text, channel_type text,
  thread_id text, content text not null, source_session_id text, on_wake integer not null default 0);
  create table destinations (name text, display_name text, type text, channel_type text, platform_id text, agent_group_id text);`;
const OUT_SCHEMA = `create table messages_out (id text primary key, seq integer unique, in_reply_to text, timestamp text not null, deliver_after text, recurrence text,
  kind text not null, platform_id text, channel_type text, thread_id text, content text not null);`;

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsc-"));
  const sessions = path.join(dir, "sessions"), vault = path.join(dir, "vault"), stateDir = path.join(dir, "state");
  for (const d of [sessions, vault, stateDir]) fs.mkdirSync(d);
  const cfg = validateConfig({ sessionsDir: sessions, vaultRoot: vault, stateDir, timezone: "America/Chicago", names: { cli: "DMJ", CLI: "DMJ" },
    groups: [{ id: "ag-lumen", writer: "lumen", agentName: "Lumen" }] });
  const session = (g, s) => {
    const sd = path.join(sessions, g, s);
    fs.mkdirSync(sd, { recursive: true });
    const i = new DatabaseSync(path.join(sd, "inbound.db")), o = new DatabaseSync(path.join(sd, "outbound.db"));
    i.exec(IN_SCHEMA); o.exec(OUT_SCHEMA);
    return {
      sd,
      destination: (d) => i.prepare("insert into destinations values (?,?,?,?,?,?)").run(d.name, d.display_name, d.type, d.channel_type ?? null, d.platform_id ?? null, d.agent_group_id ?? null),
      inbound: (seq, ts, content, o2 = {}) => i.prepare("insert into messages_in (id, seq, kind, timestamp, channel_type, platform_id, content) values (?,?,?,?,?,?,?)")
        .run(`in-${seq}`, seq, o2.kind ?? "chat", ts, o2.channel_type ?? "cli", o2.platform_id ?? "local", JSON.stringify(content)),
      outbound: (seq, ts, content, o2 = {}) => o.prepare("insert into messages_out (id, seq, timestamp, kind, platform_id, channel_type, content) values (?,?,?,?,?,?,?)")
        .run(`out-${seq}`, seq, ts, o2.kind ?? "chat", o2.platform_id ?? "local", o2.channel_type ?? "cli", JSON.stringify(content)),
      close: () => { i.close(); o.close(); },
    };
  };
  return { dir, cfg, session };
}
const read = (cfg, rel) => fs.readFileSync(path.join(cfg.vaultRoot, rel), "utf8");

test("localIso: local time with its offset, across a DST change", () => {
  assert.equal(localIso("2026-11-19T04:15:08.871Z", "America/Chicago"), "2026-11-18T22:15:08-06:00");
  assert.equal(localIso("2026-07-01T12:00:00Z", "America/Chicago"), "2026-07-01T07:00:00-05:00");
  assert.equal(localIso("2026-11-19T04:15:08Z", "UTC"), "2026-11-19T04:15:08Z");
  assert.equal(localIso("2026-11-19T04:15:08Z", "Asia/Kolkata"), "2026-11-19T09:45:08+05:30");
  assert.throws(() => localIso("not a time", "UTC"));
});

test("cleanName removes what the record format forbids", () => {
  assert.equal(cleanName("Da*vid\nJones", "x"), "Da vid Jones");
  assert.equal(cleanName("A → B", "x"), "A > B");
  assert.equal(cleanName("***", "fallback"), "fallback");
});

test("a conversation becomes a transcript: human without recipient, agent with one, in time order, names mapped", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.destination({ name: "cli", display_name: "CLI", type: "channel", channel_type: "cli", platform_id: "local" });
  s.inbound(2, "2026-11-19T04:15:08.871Z", { text: "Hello there", sender: "cli" });
  s.outbound(3, "2026-11-19T04:15:18.445Z", { text: "Hello! I am Lumen.\n\nNice to meet you." });
  s.inbound(4, "2026-11-19T04:21:35.521Z", { text: "What is my name?", sender: "cli" });
  s.close();
  const state = loadState(path.join(w.cfg.stateDir, "state.json"));
  const t = syncAll(w.cfg, state);
  assert.equal(t.appended, 3);
  assert.equal(t.errors, 0);
  const text = read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/cli-local.md");
  const { blocks, problems } = parseTranscript(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(blocks.map((b) => [b.from, b.to, b.ts]), [
    ["DMJ", undefined, "2026-11-18T22:15:08-06:00"],
    ["Lumen", "DMJ", "2026-11-18T22:15:18-06:00"],
    ["DMJ", undefined, "2026-11-18T22:21:35-06:00"],
  ]);
  assert.equal(blocks[1].body, "Hello! I am Lumen.\n\nNice to meet you.");
  assert.match(text, /^---\nkind: transcript\ninstance: lumen\nconversation: cli-local\nday: 2026-11-18\n---/);
});

test("running again records nothing twice, with or without the saved cursor", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.inbound(2, "2026-11-19T04:15:08Z", { text: "one", sender: "cli" });
  s.outbound(3, "2026-11-19T04:15:09Z", { text: "two" });
  s.close();
  const state = loadState(path.join(w.cfg.stateDir, "state.json"));
  assert.equal(syncAll(w.cfg, state).appended, 2);
  assert.equal(syncAll(w.cfg, state).appended, 0);                         // cursor
  const fresh = syncAll(w.cfg, { version: 1, sessions: {} });                // state lost: the producer's own idempotency
  assert.equal(fresh.appended, 0);
  assert.equal(fresh.duplicate, 2);
  assert.equal(parseTranscript(read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/cli-local.md")).blocks.length, 2);
});

test("new rows are picked up on the next pass; the state survives a restart", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.inbound(2, "2026-11-19T04:15:08Z", { text: "first", sender: "cli" });
  const sf = path.join(w.cfg.stateDir, "state.json");
  let state = loadState(sf);
  assert.equal(syncAll(w.cfg, state).appended, 1);
  saveState(sf, state);
  s.inbound(4, "2026-11-19T04:16:08Z", { text: "second", sender: "cli" });
  state = loadState(sf);
  assert.equal(syncAll(w.cfg, state).appended, 1);
  assert.deepEqual(state.sessions["ag-lumen/sess-1"], { in: 4, out: 0 });
});

test("not conversation: system rows, task prompts, cross-session echoes, empty text, non-chat output", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.inbound(2, "2026-11-19T04:00:00Z", { type: "brief_response", text: "BRIEFING" }, { kind: "system", channel_type: null, platform_id: null });
  s.inbound(4, "2026-11-19T04:00:01Z", { prompt: "daily reminder" }, { kind: "task", channel_type: null, platform_id: null });
  s.inbound(6, "2026-11-19T04:00:02Z", { text: "copy from elsewhere", sender: "x" }, { channel_type: "session-echo" });
  s.inbound(8, "2026-11-19T04:00:03Z", { text: "   ", sender: "cli" });
  s.outbound(3, "2026-11-19T04:00:04Z", { action: "brief_request", turns: "SECRET TURNS" }, { kind: "system", channel_type: null, platform_id: null });
  s.outbound(5, "2026-11-19T04:00:05Z", { text: "real reply" });
  s.close();
  const t = syncAll(w.cfg, loadState(path.join(w.cfg.stateDir, "state.json")));
  assert.equal(t.appended, 1);
  const text = read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/cli-local.md");
  assert.ok(!text.includes("BRIEFING") && !text.includes("SECRET TURNS") && !text.includes("daily reminder") && !text.includes("copy from elsewhere"));
});

test("agent-to-agent traffic carries both names", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.destination({ name: "routine", display_name: "Routine", type: "agent", agent_group_id: "ag-routine" });
  s.outbound(3, "2026-11-19T04:00:04Z", { text: "please set a reminder" }, { channel_type: "agent", platform_id: "ag-routine" });
  s.inbound(4, "2026-11-19T04:00:09Z", { text: "done, 9am", sender: "Routine" }, { channel_type: "agent", platform_id: "ag-routine" });
  s.close();
  syncAll(w.cfg, loadState(path.join(w.cfg.stateDir, "state.json")));
  const { blocks } = parseTranscript(read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/agent-routine.md"));
  assert.deepEqual(blocks.map((b) => [b.from, b.to]), [["Lumen", "Routine"], ["Routine", "Lumen"]]);
});

test("a record the producer refuses is skipped and does not wedge the cursor; sessions of one group share one writer file", () => {
  const w = world();
  const a = w.session("ag-lumen", "sess-a");
  a.inbound(2, "2026-11-19T04:00:00Z", { text: "good", sender: "cli" });
  a.close();
  const b = w.session("ag-lumen", "sess-b");
  b.inbound(2, "2026-11-19T04:00:30Z", { text: "ok too", sender: "cli" });
  b.close();
  const t = syncAll(w.cfg, loadState(path.join(w.cfg.stateDir, "state.json")));
  assert.equal(t.sessions, 2);
  assert.equal(parseTranscript(read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/cli-local.md")).blocks.length, 2);
  const c = w.session("ag-lumen", "sess-c");
  c.inbound(2, "garbage-ts", { text: "bad time", sender: "cli" });
  c.close();
  const st = loadState(path.join(w.cfg.stateDir, "state.json"));
  const t2 = syncAll(w.cfg, st);
  assert.equal(t2.skipped, 1);
  assert.equal(st.sessions["ag-lumen/sess-c"].in, 2);
});

test("only configured groups, only plain directory names, never through a symlink", () => {
  const w = world();
  const other = w.session("ag-other", "sess-1");
  other.inbound(2, "2026-11-19T04:00:00Z", { text: "not mine", sender: "cli" });
  other.close();
  const mine = w.session("ag-lumen", "sess-1");
  mine.inbound(2, "2026-11-19T04:00:00Z", { text: "mine", sender: "cli" });
  mine.close();
  fs.symlinkSync(path.join(w.cfg.sessionsDir, "ag-other", "sess-1"), path.join(w.cfg.sessionsDir, "ag-lumen", "sess-link"));
  fs.mkdirSync(path.join(w.cfg.sessionsDir, "ag-lumen", "..bad"), { recursive: true });
  const t = syncAll(w.cfg, loadState(path.join(w.cfg.stateDir, "state.json")));
  assert.equal(t.appended, 1);
  assert.ok(!read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/cli-local.md").includes("not mine"));
});

test("a missing or half-written database is left for the next pass", () => {
  const w = world();
  const sd = path.join(w.cfg.sessionsDir, "ag-lumen", "sess-1");
  fs.mkdirSync(sd, { recursive: true });
  const r = syncSession({ sessionDir: sd, group: w.cfg.groups[0], cfg: w.cfg, cursor: { in: 0, out: 0 } });
  assert.equal(r.appended, 0);
  fs.writeFileSync(path.join(sd, "inbound.db"), "not a database");
  fs.writeFileSync(path.join(sd, "outbound.db"), "not a database");
  const t = syncAll(w.cfg, loadState(path.join(w.cfg.stateDir, "state.json")));
  assert.equal(t.errors, 1);
  assert.match(t.lastError, /^ag-lumen\/sess-1: /);
});

test("config is validated", () => {
  const ok = { sessionsDir: "/s", vaultRoot: "/v", stateDir: "/st", timezone: "UTC", groups: [{ id: "ag-1", writer: "lumen", agentName: "Lumen" }] };
  assert.doesNotThrow(() => validateConfig(ok));
  assert.throws(() => validateConfig({ ...ok, sessionsDir: "relative" }), /absolute/);
  assert.throws(() => validateConfig({ ...ok, timezone: "Mars/Olympus" }), /time zone/);
  assert.throws(() => validateConfig({ ...ok, groups: [] }), /at least one/);
  assert.throws(() => validateConfig({ ...ok, groups: [{ id: "../x", writer: "w", agentName: "A" }] }), /plain name/);
  assert.throws(() => validateConfig({ ...ok, groups: [{ id: "ag-1", writer: "Bad Writer", agentName: "A" }] }), /writer id/);
  assert.throws(() => validateConfig({ ...ok, groups: [{ id: "ag-1", writer: "w", agentName: "A" }, { id: "ag-2", writer: "w", agentName: "B" }] }), /twice/);
});

test("the transcripts directory and writer are configurable; a changed target records everything again in the new place", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.inbound(2, "2026-11-19T04:15:08Z", { text: "hello", sender: "cli" });
  s.outbound(3, "2026-11-19T04:15:18Z", { text: "hi" });
  s.close();
  const sf = path.join(w.cfg.stateDir, "state.json");
  let state = loadState(sf, targetOf(w.cfg));
  assert.equal(syncAll(w.cfg, state).appended, 2);
  saveState(sf, state);
  assert.ok(fs.existsSync(path.join(w.cfg.vaultRoot, "Journal/Transcripts/2026/11/18/lumen/cli-local.md")));       // default location
  const moved = validateConfig({ ...w.cfg, transcriptsDir: "20-Daily/Transcripts", groups: [{ id: "ag-lumen", writer: "hive-nanotest-lumen", agentName: "Lumen" }] });
  state = loadState(sf, targetOf(moved));
  assert.deepEqual(state.sessions, {});                                                                     // cursors belonged to the old target
  assert.equal(syncAll(moved, state).appended, 2);
  const text = read(moved, "20-Daily/Transcripts/2026/11/18/hive-nanotest-lumen/cli-local.md");
  assert.match(text, /instance: hive-nanotest-lumen/);
  assert.equal(parseTranscript(text).blocks.length, 2);
});

test("the transcripts directory must be a plain relative path", () => {
  const ok = { sessionsDir: "/s", vaultRoot: "/v", stateDir: "/st", timezone: "UTC", groups: [{ id: "ag-1", writer: "w", agentName: "A" }] };
  for (const bad of ["/etc", "../x", "a/../b", "a//b", "", "a/./b"]) assert.throws(() => validateConfig({ ...ok, transcriptsDir: bad }), /plain relative path/, bad);
  assert.equal(validateConfig({ ...ok, transcriptsDir: "20-Daily/Transcripts" }).transcriptsDir, "20-Daily/Transcripts");
  assert.equal(validateConfig(ok).transcriptsDir, "Journal/Transcripts");
});

test("full agent ids: the agent's own messages, and agent-to-agent traffic with both ids", () => {
  const w = world();
  const cfg = validateConfig({ ...w.cfg, idPrefix: "hive-nanotest", groups: [{ id: "ag-lumen", writer: "hive-nanotest-lumen", agentName: "Lumen" }] });
  const s = w.session("ag-lumen", "sess-1");
  s.destination({ name: "cli", display_name: "CLI", type: "channel", channel_type: "cli", platform_id: "local" });
  s.destination({ name: "routine", display_name: "Routine", type: "agent", agent_group_id: "ag-routine" });
  s.inbound(2, "2026-11-19T07:17:25Z", { text: "hi", sender: "cli" });
  s.outbound(3, "2026-11-19T07:17:30Z", { text: "hello" });
  s.outbound(5, "2026-11-19T07:18:00Z", { text: "set a reminder" }, { channel_type: "agent", platform_id: "ag-routine" });
  s.inbound(6, "2026-11-19T07:18:10Z", { text: "done", sender: "Routine" }, { channel_type: "agent", platform_id: "ag-routine" });
  s.close();
  assert.equal(syncAll(cfg, loadState(path.join(cfg.stateDir, "state.json"), targetOf(cfg))).appended, 4);
  const text = read(cfg, "Journal/Transcripts/2026/11/19/hive-nanotest-lumen/cli-local.md");
  const agentText = read(cfg, "Journal/Transcripts/2026/11/19/hive-nanotest-lumen/agent-routine.md");
  assert.match(text, /> \*\*DMJ - 2026-11-19T01:17:25-06:00\*\*/);                                       // a human: name only
  assert.match(text, /> \*\*Lumen \(hive-nanotest-lumen\) → DMJ - 2026-11-19T01:17:30-06:00\*\*/);
  assert.match(text, /\^hive-nanotest-lumen-dmj-20261119t011730-0600\n/);
  assert.match(agentText, /> \*\*Lumen \(hive-nanotest-lumen\) → Routine \(hive-nanotest-routine\) - /);
  assert.match(agentText, /> \*\*Routine \(hive-nanotest-routine\) → Lumen \(hive-nanotest-lumen\) - /);
  assert.notEqual(targetOf(cfg), targetOf({ ...cfg, idPrefix: undefined }));
  assert.throws(() => validateConfig({ ...w.cfg, idPrefix: "Bad Prefix" }), /idPrefix/);
});

test("conversations: recorded only when declared (or CLI and agent traffic); the rest is skipped and the cursor moves on", () => {
  const w = world();
  const cfg = validateConfig({ ...w.cfg, conversations: [{ channel: "telegram", platformId: "tg:111", name: "telegram-dm-david", record: true }, { channel: "discord", platformId: "dc:9", name: "discord-general", record: false }] });
  const s = w.session("ag-lumen", "sess-1");
  s.inbound(2, "2026-11-19T04:00:00Z", { text: "from my DM", sender: "David" }, { channel_type: "telegram", platform_id: "tg:111" });
  s.inbound(4, "2026-11-19T04:00:01Z", { text: "from a declared-off channel", sender: "Sam" }, { channel_type: "discord", platform_id: "dc:9" });
  s.inbound(6, "2026-11-19T04:00:02Z", { text: "from an undeclared group", sender: "Eve" }, { channel_type: "telegram", platform_id: "tg:-222" });
  s.outbound(7, "2026-11-19T04:00:03Z", { text: "reply in the DM" }, { channel_type: "telegram", platform_id: "tg:111" });
  s.outbound(8, "2026-11-19T04:00:04Z", { text: "reply in the off channel" }, { channel_type: "discord", platform_id: "dc:9" });
  s.close();
  const state = loadState(path.join(cfg.stateDir, "state.json"));
  const t = syncAll(cfg, state);
  assert.equal(t.appended, 2);
  assert.equal(t.unrecorded, 3);
  const text = read(cfg, "Journal/Transcripts/2026/11/18/lumen/telegram-dm-david.md");
  assert.ok(text.includes("from my DM") && text.includes("reply in the DM") && text.includes("conversation: telegram-dm-david"));
  assert.ok(!fs.existsSync(path.join(cfg.vaultRoot, "Journal/Transcripts/2026/11/18/lumen/discord-general.md")));
  assert.deepEqual(state.sessions["ag-lumen/sess-1"], { in: 6, out: 8 });
  // declaring the group later does not reach back to what was skipped
  const later = validateConfig({ ...cfg, conversations: [...cfg.conversations, { channel: "telegram", platformId: "tg:-222", name: "telegram-group", record: true }] });
  assert.equal(syncAll(later, state).appended, 0);
  assert.ok(!fs.existsSync(path.join(cfg.vaultRoot, "Journal/Transcripts/2026/11/18/lumen/telegram-group.md")));
  assert.equal(targetOf(cfg), targetOf(later));      // declaring conversations must not restart the cursors
});

test("conversationOf: declared name, derived name, agent peers, long names hashed, recordChannels", () => {
  const cfg = validateConfig({ ...world().cfg, recordChannels: ["cli", "agent", "signal"] });
  assert.deepEqual(conversationOf({ channelType: "cli", platformId: "local" }, cfg), { name: "cli-local", record: true });
  assert.deepEqual(conversationOf({ channelType: "signal", platformId: "+1555" }, cfg), { name: "signal-1555", record: true });
  assert.deepEqual(conversationOf({ channelType: "telegram", platformId: "tg:-222" }, cfg), { name: "telegram-tg-222", record: false });
  assert.deepEqual(conversationOf({ channelType: "agent", platformId: "ag-x", peer: "Task Runner" }, cfg), { name: "agent-task-runner", record: true });
  const long = conversationOf({ channelType: "discord", platformId: "x".repeat(200) }, cfg);
  assert.ok(long.name.length <= 80 && /^[a-z0-9][a-z0-9-]*$/.test(long.name));
  assert.notEqual(long.name, conversationOf({ channelType: "discord", platformId: "x".repeat(199) + "y" }, cfg).name);
});

test("conversation config is validated", () => {
  const base = world().cfg;
  const ok = { channel: "telegram", platformId: "tg:1", name: "tg-one", record: true };
  assert.doesNotThrow(() => validateConfig({ ...base, conversations: [ok] }));
  assert.throws(() => validateConfig({ ...base, conversations: [{ ...ok, name: "Bad Name" }] }), /conversation name/);
  assert.throws(() => validateConfig({ ...base, conversations: [{ ...ok, record: "yes" }] }), /record must be/);
  assert.throws(() => validateConfig({ ...base, conversations: [ok, { ...ok, platformId: "tg:2" }] }), /used twice/);
  assert.throws(() => validateConfig({ ...base, conversations: [ok, { ...ok, name: "other" }] }), /declared twice/);
  assert.throws(() => validateConfig({ ...base, recordChannels: "cli" }), /recordChannels/);
});

test("subjects: a label on a message is kept on its header, cleaned to one short line; absent means none", () => {
  const w = world();
  const s = w.session("ag-lumen", "sess-1");
  s.inbound(2, "2026-11-19T04:00:00Z", { text: "my message", sender: "cli" });
  s.outbound(3, "2026-11-19T04:00:05Z", { text: "an answer", subject: "Dentist appointment" });
  s.outbound(4, "2026-11-19T04:00:06Z", { text: "another", subject: "**Bold**\nmulti line " + "x".repeat(200) });
  s.outbound(5, "2026-11-19T04:00:07Z", { text: "no subject here", subject: "   " });
  s.close();
  syncAll(w.cfg, loadState(path.join(w.cfg.stateDir, "state.json")));
  const text = read(w.cfg, "Journal/Transcripts/2026/11/18/lumen/cli-local.md");
  assert.match(text, /> \*\*Lumen \(lumen\) → DMJ - 2026-11-18T22:00:05-06:00\*\* Dentist appointment\n/);
  const { blocks } = parseTranscript(text);
  assert.equal(blocks[0].subject, undefined);                       // the human's message has none
  assert.equal(blocks[1].subject, "Dentist appointment");
  assert.ok(blocks[2].subject.length <= 100 && !/[*\n]/.test(blocks[2].subject) && blocks[2].subject.startsWith("Bold multi line"));
  assert.equal(blocks[3].subject, undefined);
});

test("reloadConfig: a changed config file is picked up, a bad one never replaces a working one", async () => {
  const { reloadConfig } = await import("../src/transcript/sidecar.mjs");
  const w = world();
  const file = path.join(w.cfg.stateDir, "config.json");
  const raw = { sessionsDir: w.cfg.sessionsDir, vaultRoot: w.cfg.vaultRoot, stateDir: w.cfg.stateDir, timezone: "America/Chicago", groups: [{ id: "ag-lumen", writer: "lumen", agentName: "Lumen" }] };
  fs.writeFileSync(file, JSON.stringify(raw));
  let seen = { cfg: validateConfig(raw), mtimeMs: fs.statSync(file).mtimeMs };

  let r = reloadConfig(file, seen);                                  // untouched: nothing happens
  assert.equal(r.changed, false); assert.equal(r.error, undefined);

  const more = { ...raw, groups: [...raw.groups, { id: "ag-second", writer: "second", agentName: "Second" }] };
  fs.writeFileSync(file, JSON.stringify(more)); fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  r = reloadConfig(file, seen);                                      // a new agent: picked up
  assert.equal(r.changed, true); assert.equal(r.cfg.groups.length, 2);
  assert.notEqual(targetOf(r.cfg), targetOf(seen.cfg));              // so the cursors start over, as at start-up
  seen = r;

  fs.writeFileSync(file, "{ not json"); fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
  r = reloadConfig(file, seen);                                      // bad file: old config kept, reported once
  assert.equal(r.changed, false); assert.equal(r.cfg.groups.length, 2); assert.ok(r.error);
  seen = r;
  r = reloadConfig(file, seen);
  assert.equal(r.error, undefined);                                  // not reported again until the file changes

  fs.rmSync(file);                                                   // file gone: old config kept
  r = reloadConfig(file, seen);
  assert.equal(r.changed, false); assert.equal(r.cfg.groups.length, 2); assert.match(r.error, /stat/);
});
