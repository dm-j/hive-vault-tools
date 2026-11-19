# Projected sessions (design, 2026-11-18)

Status: approved 2026-11-18 (Pi for every agent, Lumen included; rebuild each turn; briefing with a deadline). P1 (Pi provider), P2 (assembler), P3 (briefing path) and P4 (integration) built and tested against fakes; P5 (deploy, trial agent) not yet. Source of the behaviour: `dm-j/lumen-nanoclaw` (`src/modules/projected-sessions/`, `container/agent-runner/src/projected-sessions.ts`).
Target: `dm-j/hive-nanoclaw`, branch `hive`. Context: docs/nanoclaw-integration.md (build strategy, cache-aware context, hook inventory).

## 1. What a projected session is

A conversational agent that **never resumes its provider transcript**. On every wake its context is built fresh from three things:
1. a **briefing**: what the vault knows that is relevant to the incoming message, compiled by a narrow agent (the briefer), cited, new information only;
2. a **literal tail**: the last N to 2N turns of the conversation, verbatim, in a byte-stable form so the provider's prompt cache keeps hitting;
3. the **new message(s)**.

Everything else the agent knows comes from the vault, through the briefer and a recall tool. This keeps context small, cheap and free of
accumulated drift, and it is the paradigm all of David's conversational agents run on.

Old fork, in order, per wake: compile briefing (previous briefing + up to N past briefings + a compiler-lane tail + the new batch, through a briefer
subagent that searches the vault; discard failures and "peculiar" output, keep the last good briefing; a no-op sentinel is shown once and not stored)
-> render the responder's tail (anchored: start fixed, grow N to 2N, reset to the last N at 2N, or when PrefixRouter's `/cache-status` says the cache
is cold) -> write `briefing.md` and `recent-turns.md` -> the container starts a query whose first prompt is `<briefing>`, `<recent-turns>`, then the
message; follow-ups into a warm query resend only what is new; a warm query is dropped after K follow-ups or when the cache expires.

## 2. Mapping to Hive

| Piece | Old fork | Hive |
|---|---|---|
| Briefer | `claude -p --agent briefer` through a host shim | **the Seeker** (`POST /v1/brief {turns, briefings, hint}`): typed request, read-only tools, one validated `submit_briefing`, bounded budgets. Already deployed |
| Who calls it | the host, awaited before the container may read the message | the **provider** in the container asks the host through a delivery action (`brief_request`), which calls the deployment's Seeker socket; no vault or socket mount in the agent container |
| Per-session state (last briefing, history, tail anchor) | host DB tables (migrations 023, 025, 027, 028) | the session mailbox's own key-value state (`getState`/`setState`): no migration, no host tables, survives restarts, per conversation |
| Tail source | host reads `messages_in` and `messages_out` | the provider reads the same rows from its own mailbox: completed inbound chat and delivered outbound chat, agent-to-agent included |
| Cache policy | `checkCache` then a 2N count | **plan probe**: before sending, the provider asks `/cache-status` with `plan: {units}` and obeys `advice` (docs/nanoclaw-integration.md 3d) |
| Context assembly | host writes files, runner prepends XML blocks | the **Pi provider assembles** system prompt, briefing, tail and message itself. Pi builds its context each wake, so this is not a core patch |
| Lifecycle | per-group flag plus a marker file | a per-group provider choice (`pi`) and a `projected` setting; the provider never stores or resumes a continuation |

## 3. Decisions proposed

1. **Rebuild every turn; no warm queries.** The old follow-up delta logic exists to keep a Claude query warm. With a byte-stable anchored tail the
   provider's cache gives the same saving, so each message builds a fresh Pi session from (system, briefing, tail, message). Less state, nothing to reset.
2. **Briefing with a deadline, not a wall.** The briefer takes 20 to 90 s. Wait up to a deadline (proposed 25 s) for it; past that, answer with the
   last good briefing and let the compile finish for the next turn (stale while revalidate). A failed or unusable briefing never blocks and never replaces
   the last good one.
3. **Tail policy.** Per wake: `cache` cold means reset to the last N turns; warm and `advice: ok` means keep the anchor and grow to 2N; `advice: cut`
   means cut the oldest tail turns, then older briefings, until the planned units fit `maxUnits`. The decision and its reason are logged, metadata only.
4. **Briefings are derived, never evidence.** They are stored in session state, never written to the vault or a transcript, and the Seeker treats prior
   briefings as "already known, do not restate". Capped history. This is the attractor rule (vault-conventions section 13b).
5. **Tool calls are not in the tail.** Only messages (user, agent, agent-to-agent) cross turns, as in the transcript record. Tool use lives and dies inside one turn.

## 4. Build order (each step testable alone)

- **P1 Pi provider skeleton** (`container/agent-runner/src/providers/pi.ts`, skill payload): `AgentProvider` over `@earendil-works/pi-coding-agent` (pinned
  exactly; the agent-runner has no supply-chain age gate), the registered MCP tools exposed as Pi tools (so shims and core tools work), router base URL and
  session header on every request. Tested with a scripted model.
- **P2 Context assembler**: pure functions. Tail rendering (blockquotes, local time with offset, sender names), anchored growth and reset, unit counting
  (bytes / 4, the router's measure), cut-to-fit, briefing history. Tested exhaustively without a model.
- **P3 Briefing path**: the `brief_request` delivery action and module (calls the Seeker socket), the container client with the deadline and stale-while-
  revalidate, session-state persistence, failure handling. Tested with a fake Seeker.
- **P4 Integration**: `projected` per group; the provider composes P2 and P3; end to end against a mock router and Seeker.
- **P5 Deploy**: container dependency pin, image rebuild, `hive` branch release, Ansible pin, a trial agent on nanotest (Computation-like first, then a
  conversational one).

## 4a. Numbers and invariants (David, 2026-11-18)

- The briefer's cue is the last **5** turns (configurable) and the last **3** stored briefings, interleaved, oldest first, then the new message.
- The responder's tail is **12**, growing to **24**, resetting to 12 when the cache estimate expires or at 24. Never below the cue.
- **The responder must see everything the briefer assumed visible, plus the new briefing.** The briefer does not repeat what is in its cue, so the
  responder shows the last 3 stored briefings **plus the new one: 4**, not 3 including the new one (the old fork's shared cap of 3 including the
  new one left the oldest briefing visible to the briefer and invisible to the responder, so its content was never said twice). The same holds
  for turns: n >= cue, and a size cut never goes below the cue or drops a briefing (protected by default).
- Everything is oldest first, which is what makes the prefix comparable from turn to turn. The newest briefing is the last entry before the new
  message, not a leading block: a block that changed every turn would break the cached prefix for everything after it.
- Retention, measured (20-exchange simulation, share of the variable part of each request that is a byte-identical prefix of the previous one;
  the fixed system and tools prefix is reused in both): `count` (last 3 + new) 43% overall, because the oldest briefing leaves from the middle of the
  tail each turn; `window` (briefings since the window start, never fewer than 3 + new) 76%, at the cost of more briefings in the tail (up to one per
  exchange in the window). `window` is the default (decided 2026-11-18: Gemma 4 on Ollama has a ~3 min cache TTL, so resets are frequent and the window stays short); `count` remains available. Briefer caps tightened to 80-word primary, 30-word bullets.

## 4b. Lumen's model

Lumen runs on `role/conversational-agent`, a PrefixRouter alias for Ollama Cloud's Gemma 4 31B (`gemma4:31b-cloud`, `cacheTtlMs: 180000`).
So for her: the cache probe is the TTL probe (3 minutes; the router's `ttl` answer, or the assembler's time guess if the router cannot answer),
there is no price cliff, and `coldCutUnits` is optional (set it only if cold fills prove dear). Built: `container/agent-runner/src/projected/`
in hive-nanoclaw (`hive` branch), 22 tests.

## 4c. P1 de-risk findings (2026-11-18, Bun 1.3.0, `@earendil-works/pi-coding-agent` 1.5.2)

A real Pi session runs under Bun, the container runtime: it posted to `/v1/messages?beta=true`, streamed a reply from a fake
Anthropic-style server, and emitted its events (`agent_start` ... `agent_settled`). Findings that shape the provider:
- **Router cache keying works.** `models.json` provider `headers` are sent on every request, so `x-session-id` and `x-agent-group` reach
  PrefixRouter. Pi does not send them by default; the provider must.
- **Pi sets `cache_control` itself** on the system and user blocks, so the provider's prompt cache is used without extra work.
- **Pi appends `<cwd>` to the system prompt** (deterministic, but part of the prefix: keep the working directory fixed).
- **Footprint.** Installing the SDK adds 122 packages, about 150 MB, to the agent image (`pi-agent-core` + `pi-ai` alone: 87 packages, 98 MB;
  the saving is small, so the full SDK with its session and tool machinery stays). The agent-runner has no supply-chain age gate, so the version is
  pinned exactly and the lockfile committed; two postinstall scripts are blocked and unneeded.
- Still to prove: tool calls through registered MCP tools, `abort()`, and error classification, with a scripted model, in P1 proper.

## 5. Open questions

- **Values**: N for the tail (old responder 12, compiler lane separate), briefing history cap, the deadline, and the responder model (role/conversational-agent).
- **Transcript sidecar timing**: it reads the same mailbox rows; build after P3 so the record and the tail cannot disagree.
- **Recall**: the old agent also had a `recall` tool (the Seeker again, model-initiated). Granted as a shim, separate from the automatic briefing.

## 5. Briefing path and debug capture (built 2026-11-18)

**Path.** Container: `projected/brief-client.ts` writes a `brief_request` system message (cue as the briefer should read it, built by
`briefRequest`) and waits up to 25 s for the answer. Host: `src/modules/briefing` (`brief_request` delivery action) posts it to
the Seeker's socket (`HIVE_SEEKER_SOCKET`, `~/vault-services/api/seeker.sock`) and writes a `brief_response` with the same request id
(the lookup the `ncl` client and shims already use). Every failure (not configured, busy, no briefing, timeout, unreachable) is an
answer with a code, never an exception: the turn goes on with the briefings it has. The agent's container has no network path to
the Seeker. Logs carry metadata only.

**Debug capture of inference traffic** (to look at what the model was actually sent). Off by default and meant to stay off in production.
It writes conversation content to disk, which nothing else does.

| What | Switch | Where the files land |
|---|---|---|
| Responder (Pi provider) | host env `NANOCLAW_DEBUG_INFERENCE=1` (exactly `1`) | `<session dir>/debug/inference/` on the host (`/workspace/debug/inference` in the container) |
| Briefer (Seeker) | deployment var `debug_inference: true` (with `seeker: true`) | `~/vault-services/debug/` |

Each call is a pair, `NNNNNN-request.json` (the exact body sent to the router, as parsed JSON) and `NNNNNN-response.json` (the model's
message with usage), mode 0600, newest 200 files kept. Every spawn with capture on logs a warning; `hive verify` fails if the Seeker's
capture state differs from the deployment's declaration. Pi's own cache warming (default `idle`, which sends extra requests) is forced
off in both places: one request per step, ours.

## 6. Integration (P4, built 2026-11-18)

**Switch.** `ncl projected enable --group <id> [--n 12 --cueTurns 5 --keep 3 --retention window|count --ttlMs 180000 --briefDeadlineMs 25000]`
(`disable`, `show`). Settings live in the central DB (`projected_settings`, module migration); the host writes `projected.json` into the session
directory at spawn (and removes it when disabled); the Pi provider reads it. Validation refuses `n < cueTurns`. The group must also use provider `pi`.
The `brief_request` host action answers `forbidden` for a group that is not projected.

**Per turn, in the container** (`providers/pi.ts` + `projected/session.ts`):
1. The poll loop hands the provider the structured rows behind each prompt (`QueryInput.messages`, `AgentQuery.noteMessages`); they become turns
   (sender, time, text). Echo rows are not turns. A prompt with no rows (a retry nudge) becomes a `System` turn that also shows the undelivered previous reply.
2. The cue (last `cueTurns` turns + last `keep` briefings + the new message) goes to the Seeker via `brief_request`, with the deadline. Failure keeps the stored briefings.
3. The assembler builds tail + briefings + new message (router plan probe, sawtooth, cue invariant) and a **fresh Pi session** is opened with that as its single user message.
4. What the agent says is recorded as it is queued for delivery (`onMessageOut` observer), as `Name → Destination` turns.
5. State (turns, up to 24 briefings, tail anchor) is persisted in the mailbox key-value state `projected:v1`.

**Stale-while-revalidate is simpler than designed**: the deadline is the host's own Seeker call deadline, so a briefing that misses it is lost, and the
next turn simply asks again with a newer cue. Revisit if timeouts turn out to be common.

**Not yet**: external MCP servers; images and attachments in turns (text only); the transcript sidecar; a Lumen-style recall tool.

## Attention file (requirement from the operator, 2026-11-19; not built)

Agent memory also includes, in the vault, an **attention file for each projected session instance** with tools to edit or replace it. Lumen
uses it a great deal for continuity. Its contents are injected into the context **just before the literal tail** (after the system prompt
and the briefings). Three bands of bullet-point subjects: **Now** (at most 2), **Soon** (at most 3), **Back Burner** (at most 4). Her tools
add, edit and delete subjects.

Design decisions proposed (to confirm when it is built):
* **Where and who writes**: a vault role `attention` (folder from the roles map), one file per writer id (`<attention>/<writer-id>.md`). The
  agent never writes the vault directly: a small host-side service owns that one folder (the transcript sidecar's pattern: one writable mount,
  no network, a Unix socket the agent's tools call, like the Seeker's). The service, not the model, enforces the caps and the format.
* **Format** (the file is the source of truth, readable and editable in Obsidian; the service re-reads it on every operation):
  front matter (`kind: attention`, `instance`), then `## Now`, `## Soon`, `## Back Burner`, each a list of one-line subjects (a length cap),
  every bullet carrying a service-generated block id (`^a-xxxx`) so tools and `read_wiki_path` address a subject stably.
* **Tools** (Pi tools, like `ncl`): `attention_show`, `attention_add(band, subject)`, `attention_edit(id, subject)`,
  `attention_delete(id)`, `attention_replace(whole file)` (atomic reshuffles and moves between full bands; validated as a whole). An add to
  a full band is refused with the band's current subjects, so the agent decides what to drop; nothing is evicted silently.
* **Injection**: the Pi provider reads the file at each wake and renders it deterministically (byte-stable) between the briefings and the tail,
  in `> ` quote blocks marked as the agent's own notes (they may hold text derived from untrusted messages). An edit during a turn takes
  effect on the next turn. Because it sits before the tail, an edit breaks the cache from that point on; the operator accepts this, since the
  file is expected to stay unchanged for several messages in a row.
* **Human edits** (Syncthing, Obsidian) are allowed. A file that no longer validates is not injected; the last valid version is used and the
  problem is logged and shown to the agent. Previous versions are kept by the service (`History/`), cheap and append only.
* **Decided (operator, 2026-11-19): one attention file per CONVERSATION**, because conversations can wander. The file is keyed by writer id and
  conversation name, the same pair as the transcript (`<attention>/<writer-id>/<conversation>.md`), so the two line up and a new
  conversation starts with an empty file.
