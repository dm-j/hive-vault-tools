# The fact model (v1, 2026-11-23): one fact, one file

Decided with the operator 2026-11-23. Replaces "prose pages with a citation on every line" as the unit of compiled knowledge. Facts are
the source of truth; entity and topic pages become synthesised views over the ACTIVE facts about them.

## Why
* **State is data.** Whether a fact is current is a frontmatter field, so code decides what a conflict check or a search may see. A
  superseded fact cannot conflict with known information because it is not in the pool.
* **Cheap checks.** Lint reads frontmatter and a link graph; the model only judges small, pre-selected pairs.
* **Exact citations.** A one-line fact cited at note level is as precise as a block in a long page.
* **One hash per fact** makes caching and "what changed" trivial (`dirtySet`).

## The file
`<knowledge>/Facts/YYYY/<YYYY-MM-DD - Fact - Short Title>.md` (date = `valid_from`; no em dashes, nothing Windows rejects).

```yaml
---
id: fct-7c3a91e2f0b4        # stable; the file may be renamed (wikilink-aware move rewrites the links)
kind: fact
status: active               # active | superseded | invalidated | archived
about:                       # the entity/topic pages it concerns: groups facts for conflict checks
  - "[[Dr Sarah Chen]]"
certainty: CERTAIN           # CERTAIN | SPECULATIVE | DOUBTFUL | UNCERTAIN (the briefer's tags)
valid_from: 2026-09-01       # when it became true (not when we learned it)
valid_to:                    # optional; set when it stopped being true
supersedes:   ["[[2026-03-02 - Fact - Sarah Chen works at Riverside Clinic]]"]
superseded_by: []
sources:                     # evidence blocks it rests on (originals, transcripts, digests)
  - "[[Originals/2026/09/ab12cd34-letter/meta#^p3]]"
keywords: [employment, clinic]
tags: [people]
last_verified: 2026-11-23
---
Dr Sarah Chen moved to Lakeside Hospital in September 2026.
```
The body is ONE statement. Wikilink values are quoted (Obsidian reads an unquoted `[[x]]` in YAML as a nested list).

## Rules (all checked by `lintFacts`, no model)
* `id` present, unique, `fct-<hex>`; status and certainty from their lists; dates `YYYY-MM-DD`, `valid_to` not before `valid_from`.
* An active fact has at least one source; every source resolves, to a real block when it names one, and lives in an evidence area (warning if not).
* `status: superseded` if and only if `superseded_by` is non-empty. `supersedes` and `superseded_by` are reciprocal, resolve to facts, have
  no self-links and no cycles. A successor valid from an earlier date than its predecessor is a warning.
* One claim per file: several sentences, bullets or paragraphs are a `not-atomic` warning.
* `about` should be present (else nothing groups the fact) and resolve (a missing page is a blind link: an entity page to create).

## Using it
* **Incremental lint:** `dirtySet(facts, previousHashes)` = changed facts plus one-hop neighbours (supersession links); `lintFacts(root, {only})`
  reports just those. State is a map path -> hash kept OUTSIDE the vault (`FACT_STATE`); a fact with an error stays dirty until fixed.
  CLI: `cli.mjs facts lint [--all]`.
* **Conflict candidates** (`contradictionCandidates`): pairs of ACTIVE facts that share an `about` (or, with no subject, two keywords), whose
  validity periods can overlap, and that are not already linked by supersession; capped per fact. The pair `key` changes only when either
  fact changes, so a model verdict is cached against it. A model then judges each pair: consistent | contradicts | supersedes | unrelated.
  CLI: `cli.mjs facts candidates`.
* **Search** (`searchFacts`, `rankFacts`): active facts first by score; then superseded facts in date order (most recently first, or
  `--history oldest`); invalidated and archived only on request; filters `about`, `tag`, `keyword`, `asOf` (facts true on that date). Each
  hit names its successor. `rankFacts` applies the same order to any retriever's hits (qmd). CLI: `cli.mjs facts search`.

## Soft size limit (operator, 2026-11-23)
A note over **200 lines** should be split. It is a warning, never a block: `lint.mjs length <vault> [--all] [--limit N]` lists compiled pages
(`Knowledge/`, minus facts and the code-maintained `index.md`/`log.md`/`SCHEMA.md`) over the limit with their `##` sections by size, biggest
first, as the places to cut; `--all` covers every note outside evidence. The page compiler's accepted-message names any page it touched that is
over the limit. Facts are exempt (one short claim; `not-atomic` is their check); evidence is exempt. Splitting itself (moving the largest
sections to their own pages and linking them) is a later maintenance step and goes through the wikilink-aware move.

## Compile: stage, commit, review the remainder (built, behind `MANAGER_COMPILER=facts`; default stays the page compiler)
Decided with the operator 2026-11-23. The agent stages facts freely, then commits; nothing is checked or written until the commit.
* **Tools** (`src/manager/compile-facts.mjs`): `read_source`, `search_facts`, `search_pages`, `read_fact`, `create_fact`, `update_fact`,
  `discard_fact`, `invalidate_fact`, `commit_facts`, `finish_compile`. Prompt `prompts/compiler-facts.md`, rules `templates/SCHEMA-facts.md`.
* **Commit** (`src/manager/factstage.mjs`): each staged fact is checked as it moves, in staging order. Three outcomes:
  * **moved**: passed; written; the fact it supersedes gets `status: superseded`, the reciprocal link and a `valid_to`; unknown fields survive.
  * **blocked**: a hard error (unresolved source or block, bad date, already superseded, ...). Fix with `update_fact`. NEVER forceable.
  * **held**: a possible conflict with an ACTIVE fact (overlapping validity, same subject, close vocabulary or shared keyword; top three shown).
    Resolve by `commit_facts` with `acknowledge: [{ref, with: [ids shown], reason}]` (only the named pair; the reason is stored in the new
    fact's `reviewed:`), or `supersedes`, or `invalidate_fact`, or `discard_fact`.
* **Partial.** Moved facts are final; later commits re-check only the remainder, and the report shows only it. A fact that supersedes a
  staged fact which did not move is held with it. After a few attempts what is left becomes a question in `Registry/Questions` and the
  source's `compile_status` is `partial`.
* Staging is in memory, never in the synced vault. `Knowledge/index.md` does not list facts (they have their own search and lint).

## Entities and the briefer (2026-11-23)
Entities are core: every name a fact is `about` should resolve to a page. The existing AI-generated entity pages are disposable.
* **Pages are generated views** (`src/entities.mjs`): `## Current` (active facts, newest first, grouped by year past 60), `## History`
  (superseded, with successors), `## Invalidated`; each line is `statement (CERTAINTY) [[fact]]` (the briefer's own citation format);
  frontmatter `generated: true`, `entity_kind`, `aliases`, `built_from` (hash of the facts it was built from). Code rebuilds a page when
  that hash changes (`entities refresh`, also after each facts-mode ingest). Unmanaged notes that already answer to a name are left alone.
* **The entity agent** (`entity-agent.mjs`, `prompts/entity.md`) does the least a model can: one structured call per batch of NEW names
  (at least two facts each): create (kind, canonical name, aliases), alias of a nearby page, or skip. One tool, validated and applied by code;
  skips are remembered (`ENTITY_STATE`). Writes no prose. `cli.mjs entities plan|refresh|run [--write]`. On the 65-fact test set: 9 names,
  2 calls, all classified sensibly.
* **Incoming links** (`backlinks.mjs`, `cli.mjs backlinks`): resolved like Obsidian (bare names, path suffixes, relative Markdown links,
  case, aliases, frontmatter, embeds), with line and context; ambiguous names are listed apart as `possible`. The briefer's `backlinks`
  tool uses it.
* **The briefer is the consumer.** `search_vault` results are re-ranked by kind (`briefing/rank.mjs`): current facts, entity pages, other
  notes, past facts, evidence; Registry and Inbox are dropped. New tool `facts_about(name, as_of?)`: current facts, then history. On four
  real messages the share of citations that were facts rose from 1 of 7 to 16 of 17 (ship); the review question stopped appearing as
  knowledge. The briefer now reports each rejected submission's reason (`rejections`) for diagnosis.

## Nightly judge (built 2026-11-23, facts mode only)
Code finds close pairs of ACTIVE facts (`contradictionCandidates`: same subject and close, overlapping validity, not already linked by supersession).
A model then says `compatible`, `conflict` or `unclear` per pair, in batches of six through one tool that checks the answer is complete and that
a non-compatible verdict has a reason. It only reports: it never edits a fact and never picks a winner. Plan:
* **Once per pair.** The ledger (`<GIT_DIR>/judge.json`, outside the vault) keys each verdict by a hash of both facts, so a pair is asked again only
  when either fact changes. Pairs that no longer exist are forgotten.
* **Budget.** `MANAGER_JUDGE_BUDGET` pairs a night (default 20), newest recorded facts first; the rest wait.
* **Findings are questions.** `Registry/Questions/judge-<key>.md` (kind question, status open, both facts linked). A question whose pair has gone
  (a fact was superseded, invalidated or changed) is closed, never deleted.
* **Schedule.** The daemon runs it once a day at `MANAGER_JUDGE_HOUR` (default 04), only when facts mode is on, the manager is not paused and the
  router is up; the day is stamped only if no batch failed. `cli.mjs judge [--write]` runs it by hand (dry run without `--write`).
* **Real-model check:** a planted contradiction (Cytopoint given versus "no allergy injections") was found with a correct reason; seven other pairs,
  including a planted unrelated fact, were compatible; a second run made no calls.
* **Limit:** it only sees pairs the lexical closeness test proposes, so a conflict between differently worded facts about different subjects is missed.

## Not built yet
* Splitting entity pages at 200 lines beyond the by-year grouping.
* The citation-support verifier. Reconciling `move.mjs` name fixing with the older `lint.mjs`.
* qmd hits are re-ranked by kind but not yet with `rankFacts` (status and date order inside the fact class).
* Closeness for the held-conflict gate is lexical (no embeddings): it will miss differently worded conflicts. The nightly lint is the net.
* Import of the existing vault's `Fact` / `remember` / `constraint` notes (Option B). Declaring `MANAGER_COMPILER` in Ansible.

## Nightly schedule (facts mode)
03 names (dashes, case) · 04 judge · 05 entities (`MANAGER_ENTITIES_HOUR`; new names classified, pages rebuilt; skips remembered in `<GIT_DIR>/entities.json`).
