# Integrating the vault system with NanoClaw (design notes, 2026-11-18)

Status: design approved by David on 2026-11-18, including the three session states (open, closing, closed); nothing built. Hook inventory: docs/nanoclaw-hook-inventory.md. The older customised fork (`dm-j/lumen-nanoclaw`) is the specification and a
source of tests; `dm-j/hive-nanoclaw` (currently identical to upstream, 0 commits ahead) is where the work lands.

## 1. Getting the code in without a fork that drifts

- **One build, many configurations.** Every deployment on a host runs the same pinned NanoClaw tree and image, as with
  PrefixRouter and the vault tools. Per-agent differences are data (grants, flags, writer id, model role), never code.
- **A `hive` branch** = an upstream release tag + a short series of topic commits, rebased onto each upstream release,
  tagged `hive-vN`, commit pinned in Ansible, asserted by `hive verify`. Each commit carries a test.
- **Adds, not edits.** New features are self-registering modules plus a one-line barrel import. Core edits are small hooks,
  offered upstream where generic. Upstream's own rule: a skill full of reach-ins means that spot in core wants a hook.
  The old fork added 79 files and modified about 40 upstream ones (largest: agent-route 278 lines, runner core.ts 234,
  container-runner 182, poll-loop 171); that is the footprint to avoid.
- **Port, do not carry the old diff.** Re-implement against upstream's current seams (`registerDeliveryAction`,
  `registerResource`, the guard seam, router/delivery hooks used by cross-session-context).
- **Rebase canary.** A scheduled job rebases the series on upstream `main` and runs the tests, so conflicts arrive small.
- **Transcripts first as an out-of-tree sidecar** (reads `inbound.db`/`outbound.db`, no NanoClaw patch). Unverified:
  whether delivered state is readable from outside. Spike before committing.
- **Hook inventory:** done, see docs/nanoclaw-hook-inventory.md (four small gaps).

## 2. Three levels of authority

| Level | Who | Can do | Surface |
|---|---|---|---|
| Hive (operator) | the operator | create and provision deployments (Linux user, rootless Docker, PrefixRouter, vault, Syncthing); declare the **ceiling** of what a deployment may be granted | Hive provisioning UI; inventory and Ansible |
| Deployment | the agent's user | set values, add subagents, check and uncheck **grants** within the ceiling | a management page per deployment, running in the tenant's account |
| Agent | the model | nothing about its own tools, grants or identity | none |

Grants are data, changed through guarded commands (`ncl shims grant|revoke`, the same for destinations and model role), so
the page is a front end over commands that also work without it. `hive verify` asserts grants are within the ceiling.

Three kinds of grant per agent group, all following the same ceiling-and-grants model:
1. **Shims** (tools): which MCP shims the group may call. Shims that touch secrets go through OneCLI; the ceiling records
   which, so verify refuses a grant where the gateway is not configured.
2. **Destinations**: which other agents it may address (agent-to-agent).
3. **Model role**: which PrefixRouter role it runs on.

Manifest changes take effect at container spawn; the page shows "pending restart" or restarts.

## 3. Agents are narrow, and sessions are often transient

Lumen's installation: a conversational agent (projected session), a **Dispatcher** (decomposes the task by one step,
picks an agent, manages that step to completion, backtracks on failure, then starts a new Dispatcher session carrying
results so far, steps completed and the original task, until the remaining problem is trivial), and task agents
(Computation: ad-hoc scripts for arithmetic and dates; Routine: calendar). Principle: a model that does less does it
vastly better, and a transient session passes on only results, which keeps context lean.

This is the Manager/Seeker pattern (docs/manager-and-seeker.md) applied to NanoClaw: narrow typed contract, only the granted
tools, bounded work, results validated before they flow on. It has consequences here:
- **Grants are small by design.** A task agent gets the shims for its one job; the Dispatcher gets little more than the
  ability to address agents. The management page should make a minimal grant the easy default.
- **Writer ids follow the agent group**, not the session or thread. Transient sessions of one group share its writer id.
  The writer id is host-owned config (registry env), never announced by the agent.
- **A transcript is the record of one agent's own messages, whoever they are with.** For a transcript-enabled group
  (opt-in, as in the old fork) every message it sends or receives is recorded: the user, and other agents. So Lumen's
  transcript shows `Lumen → Routine`, `Dispatcher → Lumen` and `Lumen → DMJ` alike, each header carrying both names for
  agent traffic (a human's own messages carry no recipient, as in the samples). Plain agent names, no "(Agent)" suffix.
  Tool calls are not messages and are never recorded. **The criterion is the projected session:** an agent's transcript
  exists because it feeds that agent's briefing and literal tail (and the digests that cite it), so only agents that run a
  projected session have one (Lumen today). Computation, Dispatcher and Routine have none; what reaches Lumen from them is in hers.
  Transcripts are opt-in per agent group, declared in inventory and asserted by `hive verify`; the sidecar tails enabled groups only. Dispatcher and Routine are task agents and need no transcript of
  their own; what they say to Lumen is already in hers. Traffic that never touches a transcript-enabled agent (for
  example Dispatcher to Routine) is not recorded anywhere, by design.
- **The Dispatcher is a router, not a worker.** It does nothing itself: it decomposes, delegates, relays a task agent's
  questions back, and starts the next Dispatcher session with the results so far. Its grants should be close to nothing
  (addressing agents, plus whatever its gap-reporting needs), and its prompt stays minimal. The less an agent does, the better it does it.
- **Overlap is allowed and deliberate.** Lumen and Routine overlap for convenience, and Lumen may bypass the Dispatcher
  and call Routine directly, provided she remembers Routine's job is Routine's. That is a prompt-level discipline, not
  something grants can enforce. What the page can do is show it: list the shims and destinations two agents share, so an
  overlap is a visible decision and not an accident.
- **The Seeker is a natural task agent** behind the Dispatcher (`memory_recall`), and `memory_remember` writes to
  `00-Inbox/<writer>/` with the writer fixed by the registry.

## 3b. Pi as a provider for the narrow agents

Most task agents (Dispatcher, Computation, Routine) suit Pi better than Claude Code: Pi registers only the tools it is
given, so there is no built-in Bash or Write to forget to deny, no CLAUDE.md that loads behind a system-prompt replace, and
no CLI output format to track. The old fork's shim notes record all three failures. A granted shim becomes a Pi custom tool
from its manifest entry, the mechanism the Manager and Seeker already use.

Upstream's `AgentProvider` seam (`query`, `isSessionInvalid`, optional `onExchangeComplete`, `maybeRotateContinuation`)
takes non-default providers as skill payloads (OpenCode, Codex, Cursor), so a Pi provider is almost all adds. None exists
upstream. Chosen per agent group: Lumen can stay on Claude while task agents use Pi. Costs: one model call per hop
(Routine to Dispatcher to Computation and back), relay fidelity (the Dispatcher should pass results through unchanged), and
the old `isRepeatLoop` guard in agent-route must be kept in the port.

## 3c. Delegation is a stack of transient sessions

As built in `lumen-nanoclaw`: `assign_task` creates a dedicated session for one work order (`parent_session_id` points
at the assigner). Clarifying questions re-enter through reply routing, which returns to the exact session that asked.
`report_completion(SUCCESS|FAILURE)` is the final message and closes that session; a FAILURE reaches the still-open parent,
which may retry or backtrack. Guards: a repeat-loop check, a cap on consecutive messages between a pair of sessions, and
prompt rules (three agents per chain, nothing invoked twice, stop after two failures of one class).

**Confirmation loops.** Models are polite and confirm receipt of confirmations indefinitely. The fork absorbs the impulse
with a no-op tool (`acknowledge_completion`; `report_completion` is the worker-side twin). Both send `noReply: true`.
Redirecting the impulse works better than forbidding it. Today it is advisory: the flag is in the message, the loop guards
catch what slips through, and nothing in the host makes a reply impossible. For the port:
- the host drops, or delivers without waking, any send whose `in_reply_to` is a `noReply` row, so the loop cannot form;
- a message to a closed session never wakes it;
- keep the absorbing tools in every Pi and Claude tool set, and have the result say "nothing further is needed; end your turn";
- a regression test with two scripted, polite mock agents that must stop within N messages (upstream ships a mock provider);
- transcripts skip pure acknowledgments (`noReply` with no result) and keep completion reports, which carry results.

**Closing is not killing (David's design; not found in `lumen-nanoclaw` main, where `report_completion` sets
`closed` at once and the only limits are a 30-minute heartbeat ceiling and GC of spent scheduled-task sessions).** Closing a
session closes it to inbound messages only, so it can tear itself down, release resources and make notes. A timeout stops
transient sessions becoming immortal. Proposed states: `open`, `closing` (no inbound; the container runs on for a short
grace period, then the host stops it), `closed`. Each open frame also has a host-enforced maximum lifetime; passing it forces
`closing` and pops the frame with a structured `FAILURE(timeout)` to the parent unless a completion was already sent. A
message aimed at a `closing` or `closed` session is dropped, with a "session closed" notice to the sender unless it was
`noReply`. Open: may a closing session still send (a final note to its parent) or only write files?

**Direction (not built).** Make the host the stack machine: a ledger of frames (parent, depth, budget, deadline) in the
database, depth and failure counts enforced in code, a silent frame popped on timeout with a structured failure to the
parent, and carried-forward state as typed records with the original task copied verbatim by the host, never retold by a
model. The model only chooses the next step. This is the Manager pattern applied to delegation.

## 3d. Cache-aware context (a requirement to retain)

The projected session's literal tail grows N to 2N so the prompt prefix stays byte-stable, and it resets to N when the
cache is cold, judged by PrefixRouter's `/cache-status` (today `{model, cache: live|expired, probe}`, keyed by the
`x-session-id` the caller sends on inference; per-rule or per-endpoint probe type and TTL; an unreachable router or unknown
state means "do not reset on a guess", falling back to the 2N count). This must survive the port and must be implemented
by whatever assembles the context, including a Pi provider (which builds its context each wake and must send the same
session header on its own requests).

Models differ in what cold costs, so the policy is per role, data not code:
- **Very cheap cached input (DeepSeek Flash).** Warm: grow freely to 2N. Cold: cut to N, because a cold fill pays full price
  for everything sent, and a shorter tail is the saving.
- **Short TTL and a price cliff (Haiku: 5 minute cache, a repricing above 100k input tokens).** The cache state is inferred
  from time since the last send; and the outgoing input size matters even when warm: if the projected input would cross the
  cliff (with a margin) the tail is cut regardless, to stay in the affordable zone. The size cap applies warm or cold.

Decision, in order: (1) projected input over `cliffTokens x margin`: cut to fit; (2) cache cold, or unknown and older than
the TTL by the fallback guess: reset to N; (3) otherwise warm: keep growing, up to 2N. Log the decision and its reason,
metadata only.

**Design (2026-11-18): the probe takes the plan.** The assembler asks the router about the request it intends to send, and the
router, which already knows the model's cache behaviour and price shape, answers with a decision. The assembler holds no model knowledge.

Request: `POST /cache-status` with `x-session-id`, body `{model, plan: {units}}`, where `units` is the planned input size in
the router's existing breakdown units (bytes / 4; the assembler can count them with the same function). Later, optionally,
`plan.prefix`: cumulative hashes at block boundaries of the planned prompt, so the router can compare them with the last request it
sent for the session and measure the prefix that would really hit the cache (this also validates the anchored N-to-2N growth).

Response, keeping `cache` truthful (live or expired, as today) and adding the decision beside it:
`{model, cache, probe, ageMs, ttlMs, plan: {estTokens, cliffTokens, advice, reason, maxUnits}}`, with `advice` one of `ok` or `cut`,
`reason` one of `cold`, `over-cliff`, `cold-over-cliff`, and `maxUnits` the size to cut to. A warm request that would cross the cliff
is `cache: live, advice: cut, reason: over-cliff`; saying "expired" there would be a lie, and callers that only read `cache` keep
working. Callers choose how to cut (the tail, then the briefing); the router only says how much.

How the router decides, all from its own config and records: `estTokens` = planned units times the measured tokens-per-unit ratio
for this model (from usage.db; a default and a safety margin until there is data); `cliffTokens` and `cliffMargin` per rule or
endpoint (`priceCliffTokens`, default off); `ttlMs` and `probe` as today. `advice: cut` when estTokens would exceed
cliffTokens x margin (any cache state), or when the cache is cold and the model's cold fill is dear (a per-rule `coldCutUnits`, so a
cheap-cached model such as DeepSeek can say "cut to N when cold" and Haiku "cut when cold and over the cliff").

Nothing here is built. Decisions still open: size-only first and prefix hashes later (recommended), and whether `coldCutUnits` is
config or derived from the per-model price ratio in the ledger.


## 3e. The transcript sidecar (built, v0.4.0)

`src/transcript/` (`sidecar.mjs`, `daemon.mjs`) tails the enabled agent groups' session databases and appends transcript records
through the existing producer (`src/transcript.mjs`). No NanoClaw patch, no model, no network.

* **Reads** `inbound.db` (`messages_in`, `destinations`) and `outbound.db` (`messages_out`) of every session of each configured
  group, read-only (`node:sqlite`, 2 s busy timeout). A database that is mid-write or half-written is retried on the next pass.
* **Writes** `<transcripts>/YYYY/MM/DD/<writer-id>/<conversation>.md` in the vault (v0.6.0; `<transcripts>` from the roles map), one writer id
  per group (config, never the agent), one file per conversation. A conversation is a messaging group, named in config (`conversations`) or
  derived (`telegram-<id>`); agent traffic is `agent-<peer>`. It is recorded only if declared `record: true`, or its channel type is in
  `recordChannels` (default `cli`, `agent`); anything else is skipped and its cursor moves on, so declaring a conversation later never
  reaches back. hive-infra declares the DMs it finds and nothing else.
* **Subjects** (v0.6.3): if a message's content carries `subject` (the old fork's agents label every outgoing message with 2 to 5 words,
  kept only as a search cue), the sidecar writes it on the header, cleaned to one short line. The Hive fork's agent runner does not emit one yet
  (port: prompt line, `<message subject>` parsing, `send_message` parameter; a separate `hive-v` release). The
  producer is idempotent on identical content, so a lost cursor only costs time; the cursor (`state.json`, last `seq` per database
  per session) is advanced only after the records are written.
* **Records**: chat messages only. A human's message has no recipient; the agent's message is `Agent (full-agent-id) → Destination`;
  agent-to-agent traffic carries both names and both ids (the peer's id is `<idPrefix>-<its name>`, since server and deployment user
  are shared). The block id starts with the sender's full id (`^hive-nanotest-lumen-dmj-20261119t011725-0600`). Local time with the UTC offset (config timezone). Full text, up to the producer's 64 KB limit.
* **Not recorded**: tool calls, system rows (including briefing requests and responses), scheduled-task prompts, cross-session
  echoes, attachments, and briefings. Briefings are derived content and must be marked as such before they are written (vault
  conventions section 13b, requirement 2); until that exists they are left out, which is the safe side of the echo problem.
* **Names**: `names` in the config maps a raw sender or destination to the name shown (`cli` to `DMJ`).
* **Config** (`/state/config.json`, written by hive-infra from the deployment's declaration, never by an agent): `sessionsDir`,
  `vaultRoot`, `stateDir`, `timezone`, `names`, `pollMs`, `groups: [{id, writer, agentName}]`. Group ids are resolved from folders at
  apply time. Heartbeat: `/state/heartbeat.json` (counts, never text), asserted fresh by `hive verify`.
* **Deployment**: a service of the vault-services stack, opt-in per deployment (`transcript: true`), no network at all, sessions
  mounted read-only, and only `Journal/Transcripts` of the vault mounted writable.

Capture is not recall. The Seeker and the search index exclude raw transcripts by design and cite digests. Until the sealing
job and the daily digest exist, Lumen's long-term memory has the transcripts but cannot yet use them. That is the next piece.

## 4. Open questions

- Hive UI versus the upstream dashboard skill for the per-deployment page (leaning: Hive UI, dashboard read-only).
- How the management page authenticates the agent's user, given the tenant boundary and operator-blind goal.
- Shim credentials: through OneCLI (decided) and what the ceiling must record to enforce it.
- Where shims execute if the controller runs in a container, and how the pinned tools reach it.
- A Pi provider spike (Computation first), and how Pi sessions persist or deliberately do not.
- Whether the Dispatcher's agent-to-agent grants are managed on the same page as shim grants.

## Engagement, announcements and debounce (decided 2026-11-19; not built)

Generated by the host from the wiring (never by the agent, so it cannot be wrong or injected):
* Announcement on join and on any change of mode, posted in the channel and written to the transcript as a system record. Last
  announced mode is kept in the sidecar state so a restart does not repeat it. Wording, one of:
  `Agent <Name> is connected to this channel but only sees messages which explicitly "@"-mention <Name>` /
  `... and sees everything but only responds to "@"-mentions` / `... and sees everything and may respond to any message`;
  each ends with whether the conversation is recorded in the vault.
* Third mode may later get a System One classifier ("is <Name> being addressed?"): small model via the router, one-token yes/no,
  fails closed, input treated as untrusted. Separate release, only when a channel needs it.
* Debounce (per channel, configurable): messages are stored at once (transcript unaffected); only waking the agent is delayed.
  Defaults for channels: 5 s window starting at the first queued message (not reset by each message, so a busy channel cannot starve),
  flush immediately on an @-mention (the queued messages go in the same batch), flush immediately when 30 are queued and start a new
  batch. DMs: debounce 0. Settings: `debounce_ms`, `max_batch`. To build in the fork (footprint entry needed).
