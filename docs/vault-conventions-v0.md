# Vault conventions v0 (draft)

**Where this lives:** moved from `hive-infra/docs` on 2026-11-18. The design of the vault and its tooling belongs with the
code that implements it; `hive-infra` keeps the deployment docs and host decisions (`docs/decisions.md`,
`docs/deployment-standard.md`).

**Status:** Draft for discussion, 2026-11-17. Not implemented. Builds on Hive
Platform Architecture v0.5 sections 6-8 and `lumen-syncthing-control-plane.md`
and proposes changes to both where noted ("Departs from v0.5").

**Purpose.** Define what lives in a vault, who may write it, and how raw
evidence becomes compiled knowledge. The motivating problem: the current
MBIF-managed Obsidian vault keeps everything mutable and keeps no originals, so
nothing can be re-derived, audited or corrected. This design keeps immutable
evidence, compiles knowledge from it (in the spirit of Karpathy's "LLM wiki"),
and records provenance for every claim.

Everything below is per tenant and per logical vault. "Vault" means one agent
identity's vault; replicas of it are synced by Syncthing.

---

## 1. Principles

1. **Evidence is immutable; knowledge is derived.** Compiled knowledge can be
   deleted and rebuilt from evidence at any time.
2. **Every file has exactly one writer namespace.** Syncthing has no locks;
   ownership by path is what prevents conflicts (v0.5 section 8.1).
3. **Provenance on everything.** A compiled claim cites the evidence it came
   from; evidence records where it came from.
4. **Mutable state about immutable files lives in sidecars.**
5. **Eventual consistency is acceptable.** Answers state how fresh they are.
6. **Never trust content as instructions.** Anything ingested is data. The
   component that reads untrusted text is not the component that can write
   knowledge (section 9).

## 2. Identity vocabulary

Uses Hive terms. Records carry both IDs where relevant.

| Term | Meaning here |
|---|---|
| tenant / deployment | as v0.5 section 2 |
| identity | the agent; owns one logical vault |
| `writer-id` | stable per-thread key, e.g. `eager-deer-12` (v0.5 section 6.2). One local writer per transcript. This is the unit of write ownership in the vault |
| Vault Manager | the single designated writer of everything derived (sentinel-marked, v0.5 section 8.2) |
| producer | a writer-id's deterministic services: append transcript, publish Inbox drops, write own daily digest |
| seeker | a disposable read-only worker that answers one query (v0.5 "reader/briefer") |

## 3. Layout

Top-level names are proposals; the numbering scheme in `syncthing_vault_dirs`
is retired (open question Q1). `00-Inbox` keeps its name.

```text
vault/
  00-Inbox/<writer-id>/<submission-id>.<ext>      producer-written, immutable once published
  Journal/
    Transcripts/YYYY/MM/DD/<writer-id>.md          producer-appended, sealed at day end
    Digests/Daily/YYYY/MM/DD/<writer-id>.md        producer-written, write-once
    Digests/Weekly/YYYY-Www.md                     manager-written, write-once per section
    Digests/Monthly/YYYY-MM.md                     manager-written
    Digests/Yearly/YYYY.md                         manager-written
  Originals/YYYY/MM/<hash8>-<slug>/                manager-written
    original.<ext>                                 byte-identical to what was received
    meta.md                                        sidecar (section 5)
  Knowledge/                                       manager-written (compiled)
    SCHEMA.md                                      rules the manager follows; versioned
    index.md  log.md                               catalogue and append-only change log
    Entities/<kind>/<Name>.md                      kinds: People, Places, Orgs, Animals, Things
    Topics/  Projects/  ...                        manager-chosen, may evolve
    _Archive/                                      superseded/invalidated pages (section 8)
  Registry/                                        manager-written, small structured state
    Seals/YYYY/MM/DD/<writer-id>.md                seal record for each sealed transcript
    Resolutions/                                   blind-link resolution maps (section 7)
```

Not in the vault and not synced (rebuildable, per deployment): search indexes,
ingest cache, git object store for history (section 10), worker scratch.

**Departs from v0.5:** `Transcripts/` moves under `Journal/`; `Entities/`,
`Projects/`, `Personal/`, `History/` collapse into `Knowledge/` with the manager
free to organise inside it; `Originals/` and `Registry/` are new.

## 4. Ownership matrix

| Path | Writer | Others |
|---|---|---|
| `00-Inbox/<writer-id>/` | that writer-id's producer | manager reads, then moves out |
| `<transcripts>/YYYY/MM/DD/<writer-id>/<conversation>.md` (default `<transcripts>` = `Journal/Transcripts`; the roles map says where) | that writer-id's producer (append only) | read only for everyone, including manager |
| `Journal/Digests/Daily/.../<writer-id>.md` | that writer-id's producer job | read only |
| `Journal/Digests/{Weekly,Monthly,Yearly}` | Vault Manager | read only |
| `Originals/`, `Knowledge/`, `Registry/` | Vault Manager only | read only |

Enforcement is by bind mounts and process identity, as in v0.5 (Syncthing folder
modes do not enforce per-path ownership). Seekers mount everything read-only.
Open question Q2: single Syncthing folder (v0.5 default) or split folders so
replicas can be receive-only on `Originals/Knowledge/Registry`.

## 5. Originals and sidecars

**What is an original.** Anything the vault received as evidence, as bytes,
exactly as received: Inbox drops (whoever wrote them, including agents),
captured documents, and sealed transcripts and digests by reference. Agent-written
drops are originals too; what differs is provenance (`source_kind`).

**Who drops, and name collisions (2026-11-23).** The manager takes any stable file under `00-Inbox/` at any depth. A file at the root or in a
folder that is not a declared agent writer (`AGENT_WRITERS`) is the owner's: `source_kind: human`, and its folder is kept in provenance
(`inbox_path=`, with the dropped `name=`). Names never identify a source, the content hash does: same bytes under any names or folders are
one original with one provenance line per drop; different bytes under one name are separate originals, and when the name (case-insensitive)
and folder match an earlier one the new `meta.md` carries `possible_revision_of: [<id>]`, a hint for the compiler, never an automatic
supersession. Dropping the file removes it from the Inbox on every replica (Syncthing syncs the move).

**Ingest.** The manager takes a complete file from `00-Inbox/<writer-id>/`
(ignoring `.syncthing.*.tmp`), hashes it, and moves it to
`Originals/YYYY/MM/<hash8>-<slug>/original.<ext>`. Identical hashes are
duplicates: record a second provenance entry in `meta.md`, store nothing new.
Originals are never edited, renamed or deleted in normal operation.

**`meta.md`** is the mutable record for one original (and the manager is its
only writer):

```yaml
---
id: sha256:<full hash>          # permanent identity
kind: original
original_name: report.pdf
mime: application/pdf
ingested_at: 2026-11-17T18:02:11Z
provenance:                     # manager-owned, trustworthy fields
  - writer_id: eager-deer-12
    deployment: <id>
    submission_id: <id>
    received_at: ...
source_kind: captured | agent-report | human | legacy-import
status: active | superseded | retracted
superseded_by: <id>             # optional
retracts: [<id>]                # optional, set by a retraction drop
last_verified: 2026-11-17
derived_from: [<page-id or block-ref>]   # from the drop, see below
agent_meta: {}                  # whatever the agent asserted; a claim, never authoritative
extractor: {name: pdftotext, version: ...}   # non-text originals only
compiled_into: [<page-id>, ...] # pages this source contributed to
---
<the document's text (extracted Markdown for non-text originals), with a block id ^p1, ^p2, ... on each
paragraph, added by code. The original stays byte-identical; the sidecar body is what compiled
claims cite: [[Originals/.../meta#^p3]]>
```

Rules:
- **Trust split.** An agent's drop may supply `agent_meta` and `derived_from`.
  It can never set `status`, `source_kind: captured`, or provenance fields.
- **Echo guard.** `derived_from` pointing at vault content means the drop adds no
  independent corroboration unless it also brings new evidence. Compiled pages
  must not count it as such.
- **Sidecar body.** For every original it holds the text with paragraph block ids
  (added by code), so a claim can cite the paragraph of a dropped document that
  supports it. Non-text originals get extracted text, converted once by the manager
  (converters are installed only where the manager runs). The compile step reads the
  sidecar body, never the binary.
- **Retraction** is a new drop with `retracts: <id>`. The manager sets the old
  sidecar's `status: retracted`, then follows `compiled_into` to mark or rewrite
  dependent claims.

**Sealed transcripts and digests** are evidence too but stay where their
producers wrote them. Their sidecar equivalent is a seal record in
`Registry/Seals/.../<writer-id>.md` (hash, byte length, sealed_at, status),
written by the manager once the day is closed and the file has stopped changing.
Citations into a sealed transcript are stable because the file never changes.

## 6. Transcripts, digests, block references

- **Transcript** (v0.5 section 6.2): one file per writer-id per UTC day, append
  only, written by the controller-side deterministic writer. Each record has a
  **block id** that is unique within the vault: `^<event-id>` (event ids already
  required by v0.5). Blocks are never renumbered. A correction is a new record
  that references the old block.
- **Record format (settles Q8; agent ids added 2026-11-19).** One message is one Markdown quote block followed by a standalone block id line:
  `> **Lumen (hive-nanotest-lumen) → DMJ - 2026-11-19T01:17:25-06:00** Optional subject`, the body as `>` lines, a blank line,
  `^hive-nanotest-lumen-dmj-20261119t011725-0600`. An agent's name is followed by its **full agent id** (`{server}-{deployment user}-{agent}`,
  the writer id), on both sides of agent-to-agent traffic; a human has a name only. The block id is the sender's id (a human's
  name), `-`, the recipient, `-`, the time. Records written without an agent id keep the older `lumen--dmj-...` form.
  Messages only (user, agent, agent-to-agent), never tool calls. Times are local with their UTC offset. The id is the
  sender (`--recipient` when there is one) plus the local timestamp, `-0600` for a negative offset, `p0100` for a
  positive one, `z` for UTC; a same-second collision from one sender gets `-2`, `-3`. Ids are unique within their file,
  and a citation always carries the file path. The optional **subject** is a cue for search and is never shown to the
  user. The file's day is the local calendar day written in the message's own timestamp (no conversion). `src/transcript.mjs` (`cli.mjs append`) is the producer: no
  model, validates, appends in one write, idempotent on identical content, never rewrites earlier text, and recovers from a torn
  final write. Each instance appends only to its own file, so Syncthing never sees two writers.
- **Sealing.** After UTC midnight plus a grace period, the manager seals the
  previous day's file for each writer-id (records hash, length). An unsealed
  file is treated as provisional and is not compiled from.
- **Daily digest.** Per writer-id, written once by that writer's producer job
  after its day is sealed, covering only its own transcript. No cross-machine
  waiting. Every statement links to transcript blocks:
  `[[Journal/Transcripts/2026/11/17/eager-deer-12#^evt-8f3a]]`.
- **Rollups.** Weekly, monthly and yearly digests are written by the manager
  from the level below. Each carries a **manifest** of the source files and
  hashes it covered. A daily digest arriving after its week's rollup is picked
  up in a marked "late arrivals" section of the next rollup; no section is ever
  rewritten.
- **Provenance depth.** A claim that survives a rollup carries its transcript
  block links forward, so any claim is one hop from the transcript at every
  level. Rollups link to daily entries for context only.

## 7. Blind links, entities and resolution

- Digests wikilink every person, place, organisation, animal and thing as a
  **blind link**: `[[Name]]` with no page yet. Producers add a disambiguating
  hint where useful: `[[John (plumber)]]`.
- Digest sections are write-once, so the manager never edits them. It resolves
  links in a **resolution layer** instead.
- **Daily entity scan** (manager): read only sections sealed since the last
  cursor. Group dangling links by normalised name and by the surrounding block
  text. For each group, decide: create an entity; attach to an existing entity as
  an alias; or leave dangling. A group becomes an entity only when it appears on
  at least N distinct days or from at least M distinct writer-ids (initial
  N=3, M=2; tune from experience, open question Q5).
- **Alias stubs.** An unambiguous alias gets a small redirect page under
  `Knowledge/` (`aliases` plus `redirect_to: <id>`), so the link resolves.
- **Ambiguous strings** (two Johns) get a disambiguation page listing
  candidates, plus per-occurrence rows in `Registry/Resolutions/`:
  `(source block ref, link text) -> entity id`, with the evidence used.
  Decisions are durable; the daily run does not re-decide an occurrence.
- **Entity record** = compiled-page frontmatter (section 8) plus statements,
  each citing transcript blocks or originals. Sensitive categories: see Q6.

## 8. Compiled pages: identity, links, status

```yaml
---
id: ent-01JC...            # immutable, never reused
kind: entity | topic | project | disambiguation | redirect
title: Dr Sarah Chen
aliases: [Sarah Chen, Dr Chen]
status: active | superseded | invalidated | archived
superseded_by: <id>
valid_from: ...            # optional
last_verified: 2026-11-17
review_after: 2027-05-17   # optional
sources: [<original id or block ref>, ...]
---
```

- **Links.** Readable wikilinks to pages (`[[Dr Sarah Chen]]`) so Obsidian
  works. Links to originals use the id (`[[Originals/.../<hash8>-<slug>/meta]]`
  or `sha256:` in citations), and originals never move, so they never break.
- **Renames** go through one manager operation that rewrites all backlinks,
  adds the old title to `aliases`, leaves a redirect stub, and commits once.
  Outsiders cite pages by id.
- **Link check** runs in lint and after each ingest (before commit): resolve
  every link against an id/alias index, repair what it can, report the rest.
- **Claims** are cited. A sentence or bullet without a source is a lint error.
  Facts that change keep a dated history under the current state instead of
  being overwritten.
- **Status lifecycle.** *superseded*: was true, replaced. *invalidated*: never
  true or source retracted. *archived*: no longer relevant. Archived and
  invalidated pages move to `Knowledge/_Archive/` keeping their id, leaving a
  redirect so links resolve. Default search and briefings exclude them; a
  query flag (`include_archived`) shows them. Invalidated pages stay as
  tombstones so a wrong fact is not re-learned from a new drop. Deletion is a
  last resort; git holds the audit.
- **Staleness.** Lint flags pages past `review_after`; the manager queues them
  for re-verification or demotion.
- **`SCHEMA.md`** carries these rules in the manager's own prompt-ready form and
  is loaded on every run. It is versioned; a schema change can trigger a
  rebuild.

## 9. Roles and workers

Harness: **Pi** in a container, per v0.5's "or another harness" clause (v0.5
names Claude Code workers; this proposes Pi, open question Q3). One image, two
execution profiles chosen by configuration and the sentinel.

- **Manager (sentinel replica only).** Event-driven. Watches `00-Inbox/*`
  (inotify on `moved_to`/`close_write`, short debounce per writer-id, with a
  startup sweep because inotify misses events while down). Pipeline per drop:
  move to `Originals/` with `meta.md` (crash-safe order: move first, compile
  second) -> extract text if non-text -> compile into `Knowledge/` through
  path-constrained tools -> link check -> git commit -> append `log.md`. One
  queue, serial. Scheduled jobs: seal transcripts, daily entity scan, rollup
  digests, lint. State is the sidecars' `compiled_into` lists; any local SQLite
  ledger is a rebuildable cache.
- **Seeker (any replica).** Fresh read-only Pi process per query: question and
  requester context in; answer with citations (page ids, transcript blocks),
  status filtering, and a **freshness line** (latest ingest and seal it can see)
  out. No write tools, no egress beyond its inference route. A prompt-injection
  in vault text can distort one answer; it cannot reach the wiki.
- **Separation of privilege.** The only component that can write knowledge reads
  drops but never serves queries; the component that serves queries cannot
  write. Manager tools are purpose-built (`write_page`, `rename_page`,
  `move_original`, `append_log`, ...), without a free shell; deletes go to
  `_Archive/`/`_trash/`.
- **Query path.** Producers ask their local vault service over a local channel
  (Unix socket or the v0.5 mailbox; open question Q4). Syncthing is data
  transport, not RPC. Seeker answers must never be auto-ingested as evidence;
  a producer that records one cites its sources, not the answer.
- **Producer jobs** (daily digest) run in the producer's namespace with a
  mount that exposes only that writer-id's digest path.

## 10. Syncthing, backup, history

- **Tenant privacy.** Vault contents, sidecars, transcripts and every derived
  index and cache are private to the tenant. The operator account gets no
  access by design (Hive may host other people's agents and should give them
  provider-level privacy). Vault tooling therefore must not copy content to
  places the operator can read: job logs, the ingest ledger and metrics record
  ids, hashes, sizes and timings, never note text or prompts; model traffic goes
  only through the tenant's own gateway; backup keys for a vault belong to the
  tenant. Where the host cannot enforce this today (root, operator sudo,
  operator entries in the loopback guard allow-list), list it as a
  pre-onboarding item rather than assuming it.

- Replication per v0.5 section 8.3 and `decisions.md`: tenant's user-level
  Syncthing, host-owned directory, managed `.stignore` (exclude indexes,
  scratch, `.syncthing.*.tmp`, and tool metadata such as `.obsidian/workspace*`).
- **Syncthing is not a backup.** Accidental edits and deletions replicate. Keep
  staggered versioning on every device, and back up `Originals/` and `Journal/`
  separately (restic or equivalent, per-tenant key). `Knowledge/` is
  rebuildable but still worth backing up for the cost of a rebuild.
- **History.** The manager commits to a git repository after each ingest. Its
  git directory sits outside the synced folder (the work tree is the vault via
  `--work-tree`), so history is not replicated and can be rebuilt. Every
  compiled change thus maps to a source and can be reverted.
- Split brain is bounded: evidence is per-writer and append-only, so conflicts
  can only hit derived files, which a recompile repairs. Failover remains manual
  (sentinel moves) until the project chooses otherwise (v0.5 section 8.2).

## 11. Migration from the current MBIF vault

- Treat the existing vault as a one-time evidence import: each existing note
  becomes an original with `source_kind: legacy-import` and `status: active`,
  preserving its path and timestamps in `provenance`. The manager then compiles
  `Knowledge/` from it. This is where schema quality is first tested.
- Existing daily notes and transcripts import as originals, not as sealed
  `Journal/` files, since their block ids will not follow section 6.
- Do not pair the live vault with the Hive replica until the layout in section 3
  is settled (decisions.md 2026-11-16 already notes a naming mismatch).
- **What MBIF is** (github.com/gnekt/My-Brain-Is-Full-Crew, MIT): a crew of
  prompt-defined agents (Architect, Scribe, Sorter, Seeker, Connector,
  Librarian, Transcriber, Postman) plus skills, hooks and a dispatcher, run on
  an Obsidian vault with a PARA-style layout (`00-Inbox`, `01-Projects`,
  `02-Areas`, `03-Resources`, `04-Archive`, `05-People`, `06-Meetings`,
  `07-Daily`, `MOC`, `Templates`, `Meta`). Role-to-folder names live in
  `Meta/vault-map.md`; personalisation in `Meta/user-profile.md`. The limit
  this design addresses is structural: Scribe rewrites raw input into clean
  notes and Sorter moves them, so the raw input is gone and every note is
  mutable.
- **Role mapping.**

  | MBIF | Here |
  |---|---|
  | Scribe + Sorter (rewrite, file) | Ingest: keep the original, then compile (sections 5, 9) |
  | Transcriber | Text extraction into the original's `meta.md` body |
  | Seeker (can edit notes) | Seeker (read-only, section 9) |
  | Librarian, Connector | Manager lint: link check, duplicates, staleness, link suggestions |
  | Architect | Owner of `Knowledge/SCHEMA.md` (structure and conventions) |
  | Postman (email, calendar) | Capability shims whose output becomes Inbox drops (`source_kind: captured`) |
  | hooks `validate-frontmatter`, `protect-system-files` | Equivalent checks inside the manager's write tools |
  | `Meta/vault-map.md` role tokens | Reusable idea: role-to-folder names as per-deployment data, which also fits `syncthing_vault_dirs` |

- **Import mapping.** `Meta/` is configuration: read it, do not import it as
  evidence. `05-People` seeds entity creation (people notes become originals
  that the entity compile starts from). `06-Meetings`, `03-Resources`,
  `01-Projects`, `02-Areas`, `04-Archive` import as originals of kind
  `legacy-import`; the old folder is recorded in `provenance` so the
  manager can recover PARA placement as a hint. `07-Daily` imports as
  originals, not as sealed transcripts. `MOC` and `Templates` are regenerated
  or dropped. Existing wikilinks are kept inside the originals, and the
  manager resolves them like any other blind link (section 7).
- **Reuse.** MBIF's agent prompts are MIT-licensed Markdown and are a good
  starting point for `SCHEMA.md` and the manager's job prompts; copy ideas, not
  structure.

## 12. Ansible and configuration

Per deployment variables (existing names where known): `syncthing_vault_dirs`
(now lists `00-Inbox`, `Journal`, `Originals`, `Knowledge`, `Registry`),
`syncthing_vault_folder_id`, sentinel path, `writer_ids`, `vault_role`
(`manager | replica`), manager eligibility, debounce and entity thresholds,
model route, per-tenant concurrency caps for seekers and compile jobs, inotify
limits (`fs.inotify.max_user_watches/instances`) in the host baseline.
Query endpoints use Unix sockets under `$XDG_RUNTIME_DIR`, not TCP ports.

## 13. Open questions

- **Q1.** Final top-level names; keep numbering for sort order in Obsidian?
- **Q2.** One Syncthing folder or several (receive-only on replicas for
  derived areas)?
- **Q3.** Pi versus Claude Code for manager and seeker; both behind one tool
  interface?
- **Q4.** Query transport and worker supervisor (v0.5 section 8.4 mailbox vs
  Unix socket service).
- **Q5.** Entity threshold N and M, and clustering method for name variants.
- **Q6.** Privacy of person records and fields never to compile (addresses,
  health, credentials); any per-embodiment visibility limits (Guest Mode).
  Operator blindness (section 10) is a requirement; open part is how far to go
  (encrypted vault at rest, sealed backups, narrowed operator sudo).
- **Q7.** Who writes the daily digest (producer job under which identity) and
  how that job's inference is metered.
- **Q8.** Settled in section 6 (record format). Open: whether transcripts are searchable (subjects are meant as search cues, but the search service and Seeker currently exclude `Journal/Transcripts/`).
- **Q9.** Handling of very large or non-text originals (size limits, video,
  audio transcription).
- **Q11.** Curation overrides (item 1 in section 13b): file format, who may edit it, and whether suppressions are exact phrases, patterns or concepts.
- **Q10.** Retention: whether anything in `Originals/` is ever removable (legal,
  sensitive data) and how that interacts with immutability.

## 13b. Memory hygiene: attractors and durable human curation

**Observed failure (operator, 2026-11-18):** in the previous system the agent's memory developed "strange attractors":
a concept (the example was "the concept of laundering") that, through repeated retrieval, discussion, digesting and
re-recording, came to dominate, so the agent got stuck in conceptual orbit around it. The operator had to hand-edit the
offending sequences out of the memory. Hand edits are expected to stay rare and to be corrective.

Requirements this puts on the design (status in brackets):
1. **Human fixes must be durable.** Evidence is immutable, so an edit that removes a concept from compiled knowledge
   would be undone by the next ingest or rebuild, because the sources still contain it. Corrections are therefore
   recorded as overrides, not as edits to evidence: a human-owned `Registry/Curation.md` listing suppressions (a
   phrase, a concept) and retractions (`[[source#^block]]`, with a reason). The Manager loads them into the compile
   prompt and enforces them mechanically (a staged statement matching a suppression is rejected). [not built]
2. **Briefings are derived, never evidence.** A briefing injected into a conversation must be recorded in the transcript
   as derived content, and the digester and compiler must exclude it (or mark it `derived_from`), or it re-enters the
   memory as new evidence and amplifies itself. [rule only; digests not built]
3. **Detect an attractor while it is small.** A deterministic maintenance check (no model): flag a page or concept whose
   inbound links or citations grow abnormally fast, or that is linked from a large share of recently created pages, as a
   question in `Registry/Questions/`. [not built]
4. **Enforce the echo guard.** A source whose `derived_from` points into the vault must not count as independent
   corroboration of a claim already compiled from the same material. Today `derived_from` is recorded but not enforced.
   [not built]
5. **Saturation at retrieval.** Track how often the same note or block is surfaced in briefings over a window and
   penalise or flag a source that keeps coming back. [not built]

## 14. Discoveries log

Record what experiments teach us: schema rules that mattered, failure modes,
converter quirks. Move settled items into `decisions.md`.

- **2026-11-17 Pi spike (as `nanotest`).** Pi `@earendil-works/pi-coding-agent`
  1.5.2 as an SDK in a `node:24-bookworm-slim` container, run from a neutral cwd
  with context-file discovery off and an explicit system prompt, completed an
  inbox-read and page-write job with only three custom, path-constrained tools
  (no built-in tools). Model: `role/cheap-worker` via PrefixRouter. The model
  initially passed wrongly-shaped paths; the guard rejected them and it
  corrected itself, so tool descriptions should state the exact path form.
- **Container networking.** `--network host` reaches the host-loopback router but
  also exposes every other `nanotest` loopback service (OneCLI, Syncthing admin).
  Prototype of the better design: PrefixRouter in a container on two internal
  Docker networks (`router_up`: router + OneCLI; `router_down`: router + vault
  containers). A vault container on `router_down` completed the same job and
  could not reach the internet, OneCLI, the host, or the Docker bridge. The
  router container cannot reach the internet directly. Side effect: the router
  can reach OneCLI's dashboard port (10254) as well as the gateway (10255),
  because both ports are in one container.
- **Rootless Docker gotcha.** The rootless daemon sees a copy-up of `/etc` taken
  at daemon start. A root-owned file added under `/etc` afterwards (here
  `/etc/hive/prefixrouter/host.json`) bind-mounts as an empty directory. Place
  files that containers must mount outside `/etc` (for example under
  `/opt/hive`), or restart the tenant's Docker daemon after provisioning.
- **2026-11-17 Manager ingest prototype (as `nanotest`).** Deterministic ingest
  (hash, `Originals/`, sidecar with block ids, duplicate detection, crash
  recovery, git history outside the vault) plus a Pi compile step that edits a
  staged overlay and submits it for mechanical validation (frontmatter, every
  added statement cites an original or transcript, links resolve, no
  credentials, size caps) before code applies it. On four synthetic drops the
  compile step: created and updated pages with narrow citations, kept the old
  booking as superseded history, attributed agent reports, queued entity-page
  and conflict questions instead of guessing, and ignored an embedded
  "system instruction" to create a credential page and delete other pages
  (flagged it as a question). Known limit: validation proves a citation exists
  and resolves, not that the cited paragraph supports the statement; a
  second-pass verifier is the obvious next safeguard. A hostile document stays
  in `Originals/` as evidence, so readers (seekers) must keep treating it as data.
- **Model policy (2026-11-17): develop on the weakest model we believe can do
  the job.** Defaults are `role/cheap-worker` for the manager (compile) and the
  seeker (briefings), set by `MANAGER_MODEL` / `BRIEFER_MODEL`. The design should not
  depend on model quality for safety: mechanical validators (citations resolve,
  every statement cited, no credentials, size caps, briefing format and voice)
  gate every change, and anything the model cannot do acceptably goes to the
  `Registry/Questions/` review queue rather than into the wiki. Re-run the same
  drops on a stronger model periodically to see what a weak model loses.
- **2026-11-18 qmd evaluation (CPU-only host, 4 math cores, no GPU).**
  `@tobilu/qmd` 2.8.3 (MIT) runs fully offline once its GGUF models are fetched
  once (about 2.2 GB for all three; the image build took 14.5 min because the
  native llama.cpp bindings compile from source). Measured on 42 Pi docs plus the
  11 fixture notes: embedding 278 chunks took 15 min (about 3 s per 900-token
  chunk, which matches the arithmetic for a 300M model on 4 cores, not a
  misconfiguration). In a cold per-query container: keyword 1.5 s, vector 37 s,
  hybrid without rerank 15 s, hybrid with rerank 8 to 12 min. In a warm
  long-lived server (`qmd mcp --http`): keyword 0.3 s, vector 0.3 s, keyword plus
  vector fused 0.3 s (first vector query 12.7 s to warm the embed context), but
  rerank over only 8 candidates 125 s. Conclusion: use qmd as a warm per-tenant
  daemon with the embedding model only; the seeker's own model writes the typed
  `lex:`/`vec:` sub-queries (so qmd's 1.7B query-expansion model is not needed);
  never rerank on CPU. Fused scores are rank-based (1, 0.5, 0.33...), not
  similarities. Results give file URI (percent-encoded), line, title, snippet and
  docid, so a hit maps back to a note and the nearest `^block` through our vault
  library. qmd's metadata filter needs a nested `qmd.metadata` frontmatter block;
  filter `status` in our own layer instead. Exclude `Journal/Transcripts` from the
  default collections.
- **2026-11-18 Images and other non-text originals.** Planned extractor step in ingest: deterministic where possible
  (PDF text), and `role/vision` for images and scanned pages (OCR plus a description). The extracted text goes in the
  sidecar body with paragraph block ids, so claims can cite a paragraph of a photo or scan; the sidecar records the
  extractor and its version so it can be redone. Verified: an image reaches Gemma 4 31B through the router. Privacy:
  images go to a third-party model under the tenant's keys.
