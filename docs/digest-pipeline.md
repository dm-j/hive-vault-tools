# Digest pipeline and configurable vault folders (design, 2026-11-19; nothing here is built)

Written after looking at the real layout of Lumen's vault (the test copy on nanotest, structure and counts only) and re-reading
`vault-conventions-v0.md` sections 3, 6, 7, 8 and 13b. This note records what was agreed in conversation, where it differs from
the v0 conventions, and the decisions still open. Build order: roles map first, then sealing, then digests, then entity jobs.

## 1. What the real vault looks like (test copy, 2026-11-19)

| Folder | Files | Notes |
|---|---|---|
| `00-Inbox` | 0 | |
| `01-Projects` | 230 | 54 dirs |
| `02-Areas` | 413 | 81 dirs |
| `10-Entities` | 291 | 22 subfolders (Games, ...), human/agent notes |
| `20-Daily` | 949 | `Transcripts-readonly/YYYY/MM/DD.md` (172 old daily transcripts since 2026-06-26), `Digests-readonly`, `Lumen-Journals`, `Calendar` |
| `21-Weekly` | 32 | `Lumen-Journal-Digests-readonly/WeekBeginning-YYYY-MM-DD.md` (Monday start) |
| `22-Monthly` | 7 | `Digests-readonly/Month-YYYY-MM.md` |
| `23-Yearly`, `99-Archive` | 0 | empty |
| `Journal/` | 2 | added by the transcript sidecar (v0.4.0): `Transcripts/2026/11/{18,19}/lumen.md` |

The old system keeps producer-owned material inside the numbered folders in subfolders suffixed `-readonly`. The v0 conventions
retired the numbering (open question Q1) and put everything under `Journal/`, `Originals/`, `Knowledge/`, `Registry/`. The operator
wants the numbered folders kept, so folder names must be data, not code.

## 2. Roles map (folder names as per-deployment data)

Every service asks the map where a role lives; nothing hardcodes `Journal/Transcripts` (today about a dozen places do:
`src/transcript.mjs`, manager `manager/compile/stage/maintenance/ingest/index.mjs`, search ignore lists, briefing validator, api).

* **Declared once** per deployment in host_vars (`vault_map:`), rendered by Ansible into a file outside the vault and outside any
  agent-writable place (`~/vault-services/vault-map.json`), mounted read-only into every vault service. `syncthing_vault_dirs` is
  derived from the same declaration, so the two cannot disagree. `hive verify` asserts the file matches the declaration and every
  mapped folder exists.
* **Default map = the v0 layout**, so deployments that say nothing behave as designed. A map may only name relative paths inside the
  vault, no `..`, no overlap between roles that must be disjoint (checked at load).
* **Roles**: `inbox`, `entities`, `daily` (digests), `transcripts`, `weekly`, `monthly`, `seasonal`, `yearly`, `archive`, plus the
  system roles `originals`, `knowledge`, `registry`, `seals`. Ownership (who may write) is attached to the role, not to a folder name,
  so `-readonly` suffixes become cosmetic.
* Proposed map for nanotest (the numbers are yours to choose; `23-Yearly` and `99-Archive` are empty so renumbering is free):
  `inbox: 00-Inbox`, `entities: 10-Entities`, `transcripts: 20-Daily/Transcripts`, `daily: 20-Daily/Digests`, `weekly: 21-Weekly`,
  `monthly: 22-Monthly`, `seasonal: 23-Seasonal`, `yearly: 24-Yearly`, `archive: 99-Archive`, and the system roles under one folder
  such as `90-System/{Originals,Knowledge,Registry,Seals}`.
* **Moving the transcripts**: the sidecar currently writes `Journal/Transcripts` (12 blocks, nothing cites them). Doing the move
  before any digest cites a block is the cheapest moment; after that, citations pin the path. The sidecar needs the map (its writable
  mount and `transcriptPath()` take the role path) and a one-time move plus a seal-free rewrite of nothing else.

## 3. The nightly ladder

```
transcripts (local day, sealed after midnight + grace)
   -> daily digest, per writer                      (producer job, write-once)
   -> a section per day in the open weekly digest   (manager, write-once sections)
   -> on week completion: the week's digest becomes a section of its month   (manager)
   -> on month completion: a section of its season  (manager)   [seasonal level, proposed]
   -> on season completion: a section of the year   (manager)
```

Rules that make it safe to run unattended:

* **Sealing first.** A day is processed only after its transcript is sealed (`Registry/Seals/...`: hash, length, sealed_at). The
  sealing day is the **local day in the deployment's configured timezone** (the sidecar writes local days; the v0 text says UTC
  in one place and local in another, to be settled in favour of local).
* **One ledger.** Every job is keyed by (level, period, writer) and records the manifest (input files and hashes) it covered. A job
  runs again only when its inputs changed, and then it adds a marked "late arrivals" section; nothing already written is ever
  rewritten. A missed night is caught up in order from the ledger, oldest first.
* **Every statement cites.** A digest sentence without a link to a transcript block (or, at higher levels, to the digest sections
  and transcript blocks beneath it) is rejected by a deterministic validator, the way the briefer's output is. This keeps any claim one
  hop from evidence at every level (provenance depth, section 6).
* **Model and schedule.** The manager's model (`role/cheap-worker` today), run off the provider's peak window; small inputs at each
  level, so cost is dominated by the daily digest.
* **Ownership.** Daily digests are the writer's producer output; weekly and up are the manager's. Both write only under their own
  role folders and never under `transcripts` or `originals`.
* **Briefings are never input** (they are not in the transcripts; section 13b, requirement 2).

### Calendar rules to settle once and write down
* **Week to month.** An ISO week (Monday start, as the old vault names them: `WeekBeginning-YYYY-MM-DD`) belongs to the month that
  contains its **Thursday**, so a straddling week lands in exactly one month. The same rule picks the ISO year.
* **Seasons.** Meteorological, so they nest exactly in months: winter Dec-Feb, spring Mar-May, summer Jun-Aug, autumn Sep-Nov
  (northern hemisphere, the start months configurable). Quarters are the neutral alternative; seasons read more naturally for a
  personal memory.

## 4. Links, blind links and entities

* **Linking happens when a digest is written**, because digests are write-once: the digest job is given the alias index and links
  every person, place, organisation and thing, as a real link when a page or alias exists, as a **blind link** (`[[Name]]`, no page)
  otherwise. A validator checks the form. There is no later "enrichment" edit.
* **Blind links heal by themselves.** In Obsidian a link resolves by title, so creating the entity page (or an alias stub) later makes
  every older blind link live without touching any digest.
* **The nightly entity scan (manager)** reads only sections sealed since its cursor, groups dangling links by normalised name and by
  the text around them, and decides: create an entity, attach as an alias (redirect stub), or leave dangling. It creates from the
  evidence (cited statements), never from the digest wording alone.
* **Ranking is by distinct days, not raw count** (initial threshold N=3 distinct days or M=2 writers, section 7), with a cap per night
  (say 1 to 3). Reason: the most-linked thing is exactly what tends to become a strange attractor (section 13b): a page that exists is
  retrieved more, cited more, and so linked more. Counting distinct days stops one noisy day from winning; the cap bounds the damage;
  `Registry/Curation.md` suppressions (not built) veto concepts a human has retired; the attractor check (growth rate of inbound links)
  flags a page that grows abnormally fast.
* Generic nouns and unresolved name clashes go to `Registry/Questions/` for a human, not into an entity.

## 5. Existing content

The test vault already holds 291 entity notes, old daily transcripts (172 files), 32 weekly and 7 monthly digests, 25 images and 15
PDFs. Options (decision open): (a) **import as evidence**: legacy originals with `source_kind: legacy-import`, the manager compiles
new pages and digests from them; the new pipeline's first sealed day is the cutover. (b) **adopt in place**: register the existing
entity notes in the alias index as human-owned pages (the manager links to them and never rewrites them), keep old digests as
read-only history, and start new digests at the cutover. The old transcripts could later be re-digested for continuity.

## 6. Decisions needed from the operator

1. Folder map: the proposal in section 2 (including moving `Journal/Transcripts` into `20-Daily/Transcripts` now).
2. Existing content: import as evidence, or adopt in place (entities especially).
3. Calendar rules: Thursday rule for weeks, meteorological seasons.
4. Entity creation: distinct days (N=3), cap per night, and who resolves ambiguities.

## 7. Build order

1. The roles map (code reads it; Ansible renders and verifies it; default = v0; the transcript sidecar follows it).
2. Sealing and the ledger.
3. Daily digest job with its validator; then weekly, monthly, seasonal, yearly.
4. Alias index, link validator, nightly entity scan, `Registry/Questions`.
5. Un-pause the manager (the operator's decision, a separate step).
