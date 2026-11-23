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

## Not built yet
* The compile agent still writes prose pages: it needs `create_fact` / `supersede_fact` tools and a validator over this frontmatter.
* Entity/topic pages as generated views (with the hashes of the facts they were built from, so a changed fact dirties the page).
* The model judge for candidate pairs, the ticket queue and nightly budget, the citation-support verifier, findings as `Registry/Questions`.
* The briefer's `search_vault` does not use `searchFacts` yet.
* Import of the existing vault's `Fact` / `remember` / `constraint` notes (Option B).
