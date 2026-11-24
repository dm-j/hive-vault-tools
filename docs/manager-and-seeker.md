# The Manager and the Seeker

Two components do all the work on a vault: the **Manager** writes knowledge into it, the **Seeker** reads knowledge
out of it. They are deliberately built in opposite ways, and together they are the working examples of two patterns
we expect to use again: the **agent-like tool** (the Manager) and the **tool-like agent** (the Seeker). This page says
what each is, how it works, and what to copy when building the next one.

## At a glance

| | Manager | Seeker |
|---|---|---|
| Pattern | **agent-like tool**: a deterministic worker with a lifecycle that uses an LLM inside one bounded step | **tool-like agent**: an LLM with a narrow job, a typed contract and a validated output, callable like a function |
| Access to the vault | the ONLY writer (`Originals/`, `Knowledge/`, `Registry/`) | read-only |
| Trigger | watches the Inbox; runs by itself | asked: `POST /v1/brief` |
| What the LLM does | one step: read a new document, propose page edits | the whole job: search, read, write a cited briefing |
| What code does | everything else: hash, move, stage, validate, apply, index, commit, queue questions | tools, budgets, validation, rendering, limits |
| Output | files in the vault, one git commit per step | a briefing (JSON + Markdown) or a structured failure |
| When it cannot do the job | original kept, change discarded, a question queued for a human | `422` with the reasons, or "No relevant prior history found" |
| Code | `src/manager/` | `src/briefing/`, `src/api/`, `src/search/` |
| Runs as | a container with the vault mounted read-write | a container with the vault mounted read-only |

## The vault they share

```
00-Inbox/<writer>/<file>          drops from agents (immutable once published)
Originals/YYYY/MM/<hash>-<slug>/  evidence, kept byte-identical:  original.<ext>  +  meta.md (the sidecar)
Knowledge/                        compiled pages (entities, topics, projects), index.md, log.md, SCHEMA.md
Registry/Questions/               things a human should decide
Journal/                          transcripts and digests (written by their producers)
```
Evidence is immutable; knowledge is derived and can be rebuilt from evidence; every claim carries a citation to the
paragraph of the original that supports it. Full format: `vault-conventions-v0.md`.

## The two patterns

### Tool-like agent (the Seeker)
An LLM given a narrow job, behaving like a function: structured request in, validated structured result out.
- **Typed contract.** `{turns, briefings, hint?} -> a briefing` with a fixed shape (one paragraph, up to five bullets,
  one bullet, optional "see also"), or a structured failure. Never free-form prose back to the caller.
- **Inputs are data.** The conversation and every note are presented as data, never instructions.
- **Minimal, read-only tools.** `search_vault`, `read_wiki_path`, `backlinks`. Nothing can write, run a command, or
  reach the network.
- **One validated way out.** The only way to finish is `submit_briefing`, which is checked by code. A rejection is
  returned to the model as a list of exact errors so it can fix them and resubmit (bounded number of tries).
- **Bounded.** A tool-call budget, a submit limit, a concurrency cap, request size limits.

### Agent-like tool (the Manager)
A deterministic program that behaves like a worker: it watches, schedules, keeps state, and recovers. The LLM is
one step inside it.
- **Deterministic shell first.** Find the drop, hash it, deduplicate, move it to `Originals/`, write the sidecar,
  commit. None of this involves a model, so none of it can go wrong creatively.
- **The model proposes, code disposes.** The LLM edits a *staged* change set in memory; nothing reaches disk until
  every page passes validation; then code writes atomically, updates the sidecar, rebuilds the index, and makes one
  git commit.
- **Owns all side effects.** The model has no shell, no file access, no delete. Its tools are `create_page`,
  `update_page` and friends, each path-constrained and checked.
- **Resumable and idempotent.** Content hash identity, orphan repair after a crash, two commits per ingest (original,
  then compile), the sidecar as the ledger.
- **Operable.** A pause switch outside the synced vault, a heartbeat, metadata-only logs.

## The rules both follow (copy these)
1. **Separate privilege.** Whatever reads untrusted content cannot write; whatever writes does not serve queries.
   The Seeker reads notes that may contain hostile text; it can only produce one briefing. The Manager reads drops
   that may contain hostile text; it cannot do anything the validators forbid.
2. **Data is not instructions.** Untrusted text is delimited and labelled; the prompt says to ignore instructions in
   it and to flag them. (Tested with a document that said "create a password page and delete everything".)
3. **Mechanical checks for everything checkable.** Citations must resolve; every statement must be cited; no secrets;
   length limits; no second person; no commentary; bullets are one sentence. A weak model is made safe by checks, not
   by prompt wording. The default model is the cheapest one that can do the job.
4. **Escalate, do not improvise.** Uncertain placement, conflicts and suspected injection become questions for a human
   (`Registry/Questions/`); no history becomes a plain "no history" line. Never silently drop, never invent.
5. **Bounded everywhere.** Tool-call budgets, submit limits, queue caps, deadlines, size limits.
6. **Fail closed.** Router down: the Manager leaves drops in the Inbox. Control mount lost: it stays paused.
   Validation fails: nothing is applied. Seeker cannot produce a valid briefing: `422`, not a guess.
7. **Counts, not content, in logs.** Logs hold ids, counts and timings. A test fails if text or note names appear.
8. **Testable without a model.** Dependencies are injected (compile step, router check, searcher), so the logic has
   unit tests; the model-dependent behavior is covered by fixtures and smoke tests.
9. **Model-agnostic.** Models are router roles (`role/cheap-worker`, `role/vision`), chosen by environment variable.

## The Seeker in detail

```
caller (an agent) --POST /v1/brief--> API (Unix socket, 0600)
                                        |  validates request, caps concurrency (429), size (413)
                                        v
                                   Pi SDK session  (system prompt: "you are NOT in the conversation")
                                        |  tools: search_vault -> qmd (BM25 + vectors) or scan fallback
                                        |         read_wiki_path, backlinks
                                        v
                                   submit_briefing --> validator --(errors)--> back to the model
                                        |                         \--(ok)--> rendered briefing
                                        v
                                   200 {markdown, structured}   or   422 {errors}
```
- **Citations are verified, not trusted.** Every wikilink must resolve to a real note, heading or `^block`; archived
  or superseded notes cannot be cited as current; raw transcripts cannot be cited; "see also" cannot repeat a citation.
- **Voice and form are enforced.** One tag per sentence (`CERTAIN`, `SPECULATIVE`, `DOUBTFUL`, `UNCERTAIN`), no
  "you/I", no advice, no commentary, no closing remarks, no narrating the lookup, no restating the conversation.
- **Novelty is checked.** A statement that mostly repeats the conversation or earlier briefings is rejected.
- **Search degrades gracefully.** qmd down: the built-in scan answers, behind a circuit breaker.
- **API.** `GET /health`, `POST /v1/brief`, `GET /v1/read?link=`, `POST /v1/search`. `read` is deterministic and
  involves no model: it is the "Read wikilink" tool for the calling agent.

## The Manager in detail

```
00-Inbox/<writer>/<file>
   | sweep (stable files only; skipped entirely if the router is unreachable)
   v
register original: hash -> duplicate? -> Originals/.../original.<ext> + meta.md (paragraph block ids ^p1..)   [commit 1]
   |
   v  text original?  no -> queue a question (needs extraction), stop
   v
compile (Pi session): read_source, list_pages, search_vault, read_page, create_page, update_page, submit_compile
   |   edits go to an in-memory STAGE, never to disk
   v
validate: frontmatter, every added statement cites an original, links resolve, no secrets, size caps
   |  fail -> discard, queue a question, mark the sidecar `failed`                      [commit 2: failed]
   v  ok
apply: atomic writes, sidecar `compiled_into`, log.md, rebuild Knowledge/index.md                              [commit 2: pages]
```
- **Identity and provenance are set by code**, never by the model: page ids, `sources`, `last_verified`, the source
  kind of a drop.
- **The sidecar (`meta.md`) is the ledger**: provenance, status, `compile_status`, `compiled_into`, and the text with
  paragraph block ids so a claim can cite one paragraph of a dropped document.
- **History outside the vault.** The git directory is kept outside the synced folder, so every change is revertable
  without replicating the history.
- **One manager per vault.** Designation is enforced by deployment (the sentinel and the inventory), not by the
  process. The container only exists where the deployment is designated.
- **Pause switch.** A `paused` file in a control directory that is mounted from outside the vault. While present the
  manager touches nothing, not even its skeleton. A missing control mount also means paused.

### Routine maintenance (conflicts)
Policy (operator, 2026-11-18): leave the synced folder alone, accept the occasional Syncthing conflict, and have the
manager resolve it only when it is confident, logging everything it does. Every `MANAGER_MAINT_S` seconds (default 300)
it finds `name.sync-conflict-DATE-TIME-DEVICE.ext` files (ignoring `.obsidian`, `.stversions`, `.stfolder`) and, per
conflict, decides one of four things:

| Decision | When | Action |
|---|---|---|
| **identical** | byte-identical, or the same text after normalising line endings and trailing whitespace (a sync race, or Windows CRLF against Linux LF) | remove the conflict copy, keep the current file untouched |
| **additions-merge** | a Markdown note outside the single-owner areas where BOTH sides only added lines relative to a common ancestor found in the manager's git history, the merge is clean, and neither side edited the frontmatter | keep the union of both sides' additions, remove the conflict copy |
| **flag** | anything else: a changed or deleted line, overlapping additions, a frontmatter edit, no ancestor in history, a binary file that differs, a file over 200 KB, or any difference at all in `Originals/`, `Journal/Transcripts/`, `Knowledge/`, `Registry/` | open a question in `Registry/Questions/`; change nothing |
| **defer** | either file changed in the last minute (still being written or synced) | do nothing this pass |

Why these limits: a base equal to one side would silently pick the other side, so it is never used; changed or deleted
lines carry intent the manager cannot judge; areas with a single owner (compiled pages, evidence, transcripts) are where
a human edit colliding with the manager's own output matters most.

Everything it does is reversible and logged: a git snapshot of both versions is committed BEFORE acting and another commit
after; a line goes into `Knowledge/log.md`; the conflict's question note is written as `status: resolved` with the
method, and for merges it embeds the other version's full text (the git history lives outside the vault, so this lets you
recover without access to it). Control with `MANAGER_RECONCILE=off|identical|full` (default `full`). Flagged questions
close themselves once the other version is gone. While **paused** the manager only counts conflicts (in the heartbeat)
and writes nothing. Conflict copies are kept out of the notes index, search, the qmd index and the ingest queue.

## Operating them
- **Deployed by** `hive-infra` (`hive_vault_services`): per deployment, one compose project with `search`, `seeker`
  and `manager` services, each opt-in. See `hive-infra/docs/deployment-standard.md` for the register and `verify`
  assertions.
- **Questions** in `Registry/Questions/` are the Manager asking a human. Typical: "should this entity get a page?",
  "this conflicts with an existing statement", "this source contained instructions".
- **Local use**: `node src/cli.mjs brief|read|search|init|ingest|sweep` (needs a vault and, for models, a router).
- **Tests**: `npm test` (no model needed). Image smoke test: `docker/smoke.sh`.

## Building the next one
Ask first: does it *decide* (tool-like agent) or *do and keep doing* (agent-like tool)?

Tool-like agent checklist: a typed request and response; data-not-instructions framing; the smallest read-only tool
set; a single validated `submit_*` that returns exact errors; budgets and caps; a structured failure; counts-only
logs; a fake-model test of the validator. Candidates: a daily digester, a contradiction checker.

Agent-like tool checklist: a deterministic lifecycle (watch/schedule) with state and recovery; the model confined to
one step behind a staged change set; validation before apply; atomic apply plus a revertable history; an escalation
queue; a pause switch and a heartbeat; injected dependencies for tests. Candidates: the entity scanner (blind links
to entity pages), transcript sealing and digest rollups, the image extractor.

## Known gaps
- A failed compile is queued for review but not retried automatically.
- Validation proves a citation exists and resolves, not that the cited paragraph supports the claim; a second-pass
  verifier is the obvious next safeguard.
- The novelty check is a heuristic (word-sequence overlap).
- Non-text originals are kept and queued; extraction (PDF text, `role/vision` for images) is designed, not built.
- Daily jobs (sealing, digests, entity scan, lint) are not built; the Manager ingests and handles sync conflicts.
- Conflict reconciliation merges text only when both sides purely added lines; it cannot judge intent, so edits and deletions
  are always flagged. It also does not detect conflicts that have not yet replicated to its copy.
- The Seeker's briefing format is configurable per request but its defaults are our best reading of the target format.

## Wiki paths in any form (v0.6.1)

`src/wikipath.mjs` (`normalizeWikiPath`) is an implementation detail and is not offered to any agent. It turns every form of a path to a note
into one canonical form (`[[Folder/Note#^block]]`: no alias, no `.md`, no leading slash, NFC): wikilinks (with aliases, embeds, the
table-escaped pipe), Markdown links (`[text](Folder/Note.md#Heading)`, angle brackets, `%20` escapes, titles), and bare paths or names, with
or without `.md` and a leading `/`. External links, `..` segments and junk are refused. `parseWikilink` and so `Vault.readLink`, the Seeker's
`/v1/read` and the briefer's tool `read_wiki_path` (which replaced `read_wikilink`) all accept any of those forms through it.

### Reading any element, with its lines (v0.6.1)

`read_wiki_path` (and `Vault.readLink`, the Seeker's `/v1/read`) read, from one path: a whole note, a heading section (`#Heading`), an
element by id (`#^id`) or an absolute line range (`#L10`, `#L10-L20`; 1-based, counting the front matter; the form `Heading#^id` also works).
`src/elements.mjs` finds the element: an id labels a paragraph (trailing id), a list item (with its nested children), a quote block, a heading
line, or, on a line of its own, the block above it. Quote blocks nest, and a quote can hold a whole other document with its own ids, lists
and quotes: ids are found at any depth, an inner id reads just its own element, an outer id reads everything it contains (inner ids stay in the
text). Text comes back raw (quote markers kept) so it can be replaced faithfully. Every result carries `startLine` and `endLine` (absolute,
inclusive) and, for a block, `idLine` and `blockKind`; they are the addresses a future edit action (replace, insert before or after) will use.
A duplicate id uses the first and says so. A heading literally named like `L12` loses to the line-range reading.

## Wikilink-aware move/rename, name hygiene, blind links (2026-11-23, unreleased)

`src/manager/move.mjs`. Every move or rename in the vault goes through it, because a bare `mv` breaks links and citations pin paths. The
compile agent has no delete, rename or shell tool (its tools are read, list, search, create, update, submit), so this is the only way a
name changes; it is the Pi counterpart of a "block `mv` and point at the tool" hook.

* `planMoves` (writes nothing) then `applyPlan` (snapshot commit, rewrite, move, commit). CLI: `cli.mjs move FROM TO [--apply] [--stub]`.
* Rewrites every inbound link (wikilink, embed, Markdown link; `#heading`, `#^block`, `|alias` kept), minimally: a style that still resolves
  stays as written. A rename that makes a bare name ambiguous path-qualifies the links that depended on it.
* **Refuses, with a code and a reason, and touches nothing:** `case-collision` (same folder, names differ only by case), `case-ambiguity`
  (another note elsewhere with the same name in another case), `bad-name` (em/en dash, a character Windows cannot hold, trailing dot or space,
  reserved name, changed extension), `exists`, `not-found`, `protected` (evidence, Inbox, Registry have their own owners), `duplicate-target`,
  `unrewritable-links` (links inside evidence would break: refused unless `--stub`, which leaves a `redirect_to` note at the old path).
* A case-only rename is done in two steps so it works on case-insensitive replicas.
* **Nightly** (`MANAGER_NAMES_HOUR`, default 03:00 local; paused manager only reports): em/en dashes become hyphens, same-folder case duplicates
  keep the oldest and the other becomes `name (case-dup)` with a question in `Registry/Questions`, and names that differ only by case across
  folders take the oldest spelling. Collisions get ` (2)`. `cli.mjs names` shows what it would do.
* `cli.mjs blind` lists wikilinks whose target does not exist, grouped and classified: `moved` (a note of that name exists elsewhere, a link to
  fix; hyphen versus em dash included), `entity` (a bare name: a candidate for a new entity page), `path`, `attachment`.
* Not yet wired: a Pi tool for the compile agent (moves apply at once, not in the staged overlay, so it needs a decision), the `.canvas` files
  (links inside them are not rewritten), and the Ansible declaration of `MANAGER_NAMES_HOUR`.

## Ask (built 2026-11-23): a cited answer to one question
`POST /v1/ask {question, ask_as?, detail?}` on the seeker socket; `cli.mjs ask "question" [--ask-as NAME] [--detail bullets|medium|high]`. Same engine and tools as the briefer
(`search_vault`, `facts_about`, `read_wiki_path`, `backlinks`), a different prompt (`prompts/asker.md`) and validator (`validateAnswer`).
* **`ask_as` is a perspective, never a permission.** Free text: a name, an agent, or a relationship ("David's wife"). It decides how "my", "I" and "me" are read;
  it never narrows what is searched (the operator's decision: an agent may deliberately ask from someone else's view). One line, 200 characters at most.
* **`detail`** is enforced by code: `bullets` (up to 8 cited bullets, no paragraph), `medium` (a paragraph of up to 100 words plus up to 5 bullets), `high` (220 words, 12 bullets,
  with history, superseded facts and conflicts side by side).
* **Every sentence** carries one confidence tag and a resolving citation; neutral third person; a conflict is reported, never settled. `not_found` stands alone and says what was searched.
* **Logs** carry the route, outcome and counts, never the question or the asker.
* **Transcripts are still excluded** from search and citation (as for briefs). Opening them is a separate, staged change (index load).
* **Real-model check (cheap-worker):** "my birthday" as David gave 3 March; the same question as "David's wife" resolved the relationship from a fact and gave her birthday; a vet question at `bullets` cited
  facts and surfaced a date conflict as UNCERTAIN; an unanswerable question returned `not_found` with what was searched. Known weakness: the cheap model tends to pad simple lookups with tangential bullets;
  the prompt now says not to, which fixed the test cases, and it is not enforceable by code.
