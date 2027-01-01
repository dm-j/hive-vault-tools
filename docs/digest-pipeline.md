# Digest pipeline and configurable vault folders (design, 2026-11-19; the daily digest step is being built, see "Update 2026-11-24")

## Update 2026-11-24 (operator): hosts digest only their own agents; shortly after local midnight
* **A host digests only the writers declared on it.** The list is derived by Ansible from the same `transcript_groups` declaration the transcript sidecar uses, and verify
  asserts both agree. A writer folder in the transcripts tree that is not on the list arrived by sync from another host and is never read. Each host therefore writes only
  files named for its own writers, two hosts can never produce the same digest, and a partitioned host rejoins without conflicts. (Built: `writerDays`, `DIGEST_WRITERS`.)
* **Schedule:** a few minutes after local midnight (the agent's zone, as the sidecar's day folders), replacing the 04:07 slot below: the day is final once midnight has passed.
  Per writer the oldest and the newest undigested day, as decided. Wired into the manager daemon (`MANAGER_DIGEST_WRITERS`, `MANAGER_DIGEST_ZONE`, `MANAGER_DIGEST_AFTER_MIN` default 7 plus a 0 to 5 minute jitter per day, `MANAGER_DIGEST_VARIANT` default `memory`): once per local day, or at start-up if missed; dormant unless writers are declared. `cli.mjs digest due|run|compare` runs by hand.
* **The model cites block NUMBERS; code writes the wikilinks** (`[[transcript#^block-id]]`), so a citation can never be invented. Emoji-only blocks are dropped before the model sees them
  (acknowledgement loops). A day of only noise needs no model call.
* **Every digest line carries an id `^001`, `^002`, ... (the original digester's form)**, so a weekly digest can cite one claim of a daily one (`[[digest#^007]]`). Ids are targets of
  citations, so they are never renumbered: a later run for the same day (late arrivals) must append under a marked section and continue the numbering. Built: `digestDay` appends late arrivals under a marked section; if the digested part of a transcript changed it writes nothing and opens a Registry question.
* **Adopted variant: `memory`** (2026-11-24; retrieval test 12 of 12, every answer citing one digest line, against 10 of 12 for `minutes` and `eventlog`).
* **Prompts and conventions belong to the system, not to an agent instance** (operator, 2026-11-24): `prompts/` and `templates/` ship inside the pinned build, so a new tenant gets them from the release, never from a vault; `verify` asserts the deployed build holds them.
* **Prompt variants** live in `prompts/digest/` (`chronicle`, `topics`, `actionable`, `minutes`, `eventlog` = the old digester's labelled log); compare them with `digest compare`.
  One call per day (chunk size raised via `--chunk`) gave shorter and better digests than 36k-character chunks.


Decisions recorded 2026-11-19 (operator): quarters instead of seasons; ISO weeks with the Thursday rule; each digest run takes the
oldest and the newest undigested day; the old records are imported as the base; entity ambiguity is resolved by asking the user
through a conversational agent; writer ids are `{server}-{deployment-user}-{agent}`. Marked **(decided)** below.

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
* **Roles**: `inbox`, `entities`, `daily` (digests), `transcripts`, `weekly`, `monthly`, `quarterly`, `yearly`, `archive`, plus the
  system roles `originals`, `knowledge`, `registry`, `seals`. Ownership (who may write) is attached to the role, not to a folder name,
  so `-readonly` suffixes become cosmetic.
* Proposed map for nanotest (the numbers are yours to choose; `23-Yearly` and `99-Archive` are empty so renumbering is free):
  `inbox: 00-Inbox`, `entities: 10-Entities`, `transcripts: 20-Daily/Transcripts`, `daily: 20-Daily/Digests`, `weekly: 21-Weekly`,
  `monthly: 22-Monthly`, `quarterly: 23-Quarterly`, `yearly: 24-Yearly`, `archive: 99-Archive`, and the system roles under one folder
  such as `90-System/{Originals,Knowledge,Registry,Seals}`.
* **Moving the transcripts**: the sidecar currently writes `Journal/Transcripts` (12 blocks, nothing cites them). Doing the move
  before any digest cites a block is the cheapest moment; after that, citations pin the path. The sidecar needs the map (its writable
  mount and `transcriptPath()` take the role path) and a one-time move plus a seal-free rewrite of nothing else.

## 3. The nightly ladder

```
transcripts (local day, sealed after midnight + grace: moved from the live folder to the archive, then digested; a failed digest moves them back)
   -> daily digest, per writer                      (producer job, write-once)
   -> a section per day in the open weekly digest   (manager, write-once sections)
   -> on week completion: the week's digest becomes a section of its month   (manager)
   -> on month completion: a section of its quarter (manager)   (decided: calendar quarters, 2026-Q1 = January to March inclusive)
   -> on quarter completion: a section of the year  (manager)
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

### Calendar rules (decided)
* **Weeks.** ISO 8601 weeks (Monday start; the old vault's `WeekBeginning-YYYY-MM-DD` names match). A week belongs to the month that
  contains its **Thursday**. Provenance, honestly: ISO 8601 itself defines week 1 of a year as the week containing that year's first
  Thursday, which is how it decides which year a week belongs to (at least four of its seven days fall in that year). The standard
  does not assign weeks to months; using the Thursday for months is the same principle applied one level down, so a straddling week
  goes to exactly one month and always has at least four of its days there.
* **Quarters.** Calendar quarters: `2026-Q1` is January to March inclusive, Q2 April to June, Q3 July to September, Q4 October to
  December. Months nest exactly in quarters and quarters in years.
* **Which day a job takes (decided).** Each digest run, per writer, takes the **oldest undigested day and the newest undigested
  day**. Normally they are the same day, so it does one. After an outage or a backlog, the newest day is still digested at once
  (the present stays current) and the oldest is drained one per night, so a backlog is caught up over time without one agent
  producing a burst of writes for Syncthing to replicate. Bulk backfill (for example re-digesting the old transcripts) is a separate
  explicit operator action with its own rate limit.
* **Rollups wait for completeness, not for the calendar.** Because a backlog drains from the old end, a weekly or monthly digest is
  built only when every sealed day in its period has a daily digest (or is recorded as empty). That avoids rollups that are
  immediately followed by "late arrivals" sections.

### Schedule (decided, operator, 2026-11-19)
* **Digest jobs** start at **04:07 local time plus a random 0 to 10 minutes** (fresh each night), so deployments and agents do not hit
  a provider at the same moment. In one run, per writer: the day's daily digest (the oldest and the newest undigested day), then the
  weekly section for it, and, only when the period is now complete, the week into its month, the month into its quarter, the quarter
  into its year.
* **Entity creation** starts at **05:07 local time** (same jitter), after the digests have finished, so the blind links it counts and
  the evidence around them are the freshly written ones, and new entity pages exist before the morning's conversations.
* **The clock is the earliest start, not the guarantee.** The entity job starts only when the ledger shows tonight's digest jobs
  finished; if they have not, it waits and retries (every few minutes) until a cut-off (say 08:00), then skips the night and the next
  night's run catches up. A host that was down at 04:07 runs the missed jobs at start-up, with the same small jitter.
* **Time zone**: the deployment's configured zone (the same one the transcripts use). 04:07 exists on every day in every zone with
  daylight saving (transitions are at 01:00 to 03:00), so there is no skipped or repeated slot.
* **Provider load**: 04:07 to 05:07 Central is outside the providers' known peak windows (the router's schedule example puts DeepSeek's
  peak at 12:00 to 18:00 UTC on weekdays, which is 06:00 to 12:00 local in winter). The model route is the manager's (`role/cheap-worker`).
* **Config** (per deployment, defaults shown): `digest_time: "04:07"`, `entities_time: "05:07"`, `jitter_minutes: 10`,
  `entities_cutoff: "08:00"`. The manager's pause switch still stops all of it. `hive verify` asserts that the ledger's last
  completed run is under about 26 hours old once the manager is un-paused.

## 4. Links, blind links and entities

* **Linking happens when a digest is written**, because digests are write-once: the digest job is given the alias index and links
  every person, place, organisation and thing, as a real link when a page or alias exists, as a **blind link** (`[[Name]]`, no page)
  otherwise. A validator checks the form. There is no later "enrichment" edit.
* **Blind links heal by themselves.** In Obsidian a link resolves by title, so creating the entity page (or an alias stub) later makes
  every older blind link live without touching any digest.
* **The nightly entity scan (manager)** reads only sections sealed since its cursor, groups dangling links by normalised name and by
  the text around them, and decides: create an entity, attach as an alias (redirect stub), or leave dangling. It creates from the
  evidence (cited statements), never from the digest wording alone.
* **The attractor risk is reinforcement, not re-creation.** Once an entity exists nothing creates it again (the page is found by title
  or alias), so duplicates are not the worry. The worry is what happens afterwards: a page that exists is retrieved more, so cited
  more, so linked more, which strengthens it further (section 13b). That is handled at retrieval (saturation tracking) and by the
  growth-rate check below. The choice of WHICH blind link becomes a page first is the smaller, one-time part:
* **Entity creation rule (decided, operator, 2026-11-19).** Each night, every candidate that has **at least three blind links in total**
  (global count across the vault's digests) becomes an entity. If no candidate reaches three, **one entity is created, picked at
  random from the outstanding blind links**, so the set of entities keeps growing and rare links are not starved. The entity is
  written from the information in and around the places it is mentioned: the evidence is the surrounding text of each mention,
  every statement cited to its source block, nothing from outside the vault. Open: a safety cap per night (see below), because the
  first nights over the imported vault could qualify hundreds of links at once.
* *Superseded proposal (kept for the reasoning):* ranking by distinct days with N=3 or M=2 writers and a nightly cap of 1 to 3.
* **Ranking is by distinct days, not raw count** (initial threshold N=3 distinct days or M=2 writers, section 7), with a cap per night
  (say 1 to 3). Reason: the most-linked thing is exactly what tends to become a strange attractor (section 13b): a page that exists is
  retrieved more, cited more, and so linked more. Counting distinct days stops one noisy day from winning; the cap bounds the damage;
  `Registry/Curation.md` suppressions (not built) veto concepts a human has retired; the attractor check (growth rate of inbound links)
  flags a page that grows abnormally fast.
* **Entity ambiguity is resolved by asking the user through a conversational agent (decided).** The manager does not guess between two
  Johns or decide whether a generic noun is an entity: it writes a question to `Registry/Questions/` and the conversational agent
  (Lumen) puts it to the user in conversation and brings back a ruling. The ruling is durable (`Registry/Resolutions`) and should cite
  the transcript block where the user answered, so it is evidence and not an agent's say-so. Open design: the path from the manager to
  the agent (a drop that a NanoClaw module turns into a message in her session) and back (the answer is already in the next sealed
  transcript, so the manager can find the block and record the ruling the next night).

## 5. Existing content (decided: import as the base)

The test vault already holds 291 entity notes, old daily transcripts (172 files), 32 weekly and 7 monthly digests, 25 images and 15
PDFs. These are **imported as evidence** (legacy originals, `source_kind: legacy-import`, paths and timestamps kept in provenance) and
used as the base for the new system; the first sealed day of the new pipeline is the cutover. The point of importing is to find where
the system reports friction, so friction is recorded as it appears (a running list in `Registry/Questions/` and in the discoveries
log), not designed away in advance. The existing entity notes are the first thing to watch: they were written by hand and by agents
and are mutable, which the compiled-page model does not expect.

## 5b. Writer ids (decided): `{server}-{deployment-user}-{agent}`

The transcript file, digest files and every citation carry a writer id of the form `{server-name}-{deployment-linux-user}-{agent}`,
for example `hive-nanotest-lumen`. It says where a transcript came from, and it never labels an instance as primary, copy or clone:
several deployments may run the same agent, and an agent that read "lumen-2" or "lumen-replica" in a citation might conclude it is
not the real one (some do, and are distressed by it). Every instance has the same shape and none is privileged. The name shown in the
record header stays the agent's own (`Lumen → DMJ`). Derived by Ansible (`inventory_hostname`, the account name, the group's agent
slug) so nobody types it; `verify` asserts it. The pattern already fits the producer's writer-id rule (lowercase letters, digits and
hyphens, up to 64 characters). Migration: the two existing files named `lumen.md` are renamed together with the folder move
(section 2), while nothing cites them.

## 6. Decisions

Decided: quarters; the Thursday rule; oldest and newest undigested day per run; import the old records as the base; ambiguity resolved
by the user through the conversational agent; writer ids as in 5b; entity creation at three or more blind links in total, else one random.

Also decided (operator, 2026-11-19): the folder map in section 2 for nanotest, as proposed (numbering stays; `23-Quarterly`, `24-Yearly`,
`90-System`; transcripts and daily digests under `20-Daily`).

Also decided (operator, 2026-11-19, later):
* Moving the existing transcripts to the mapped place: done (v0.5.4).
* Safety cap on entities created per night: 10, on top of the three-blind-link rule (or one random if none).
* Per-conversation transcripts: `<day>/<writer>/<conversation>.md` (conversation from the messaging group, e.g. `telegram-dm-david`);
  block ids unchanged. DMs are recorded by default; groups and channels are not recorded until declared per deployment.
* Join and change announcement (see `docs/nanoclaw-integration.md`, "Engagement and announcements"): generated by the host from the
  wiring, not by the agent; says how Lumen engages (mentions only / sees everything, answers mentions / may answer anything) and
  whether the conversation is recorded; posted on join and whenever the mode changes; also written to the transcript as a system record.
* Text and filename hygiene tooling (normaliser, `vault-lint`): build it with v0.6.0.
* Channel debounce (see integration doc): default 5 s window, an @-mention flushes at once, a batch of 30 flushes at once; per channel,
  a DM may be 0.

Still open: nothing in this section.

Built in v0.6.0: the roles map (`src/vault-map.mjs`; `VAULT_MAP` names the file; default = v0 layout) wired into the transcript sidecar,
search ignore lists, the briefing validator, the API and briefer scan, manager init, reconcile protection and citation checks;
per-conversation transcripts; `src/hygiene.mjs` and `src/lint.mjs` (`vault-lint`). Not yet: the digest jobs, the announcement, the debounce.

## 7. Build order

1. The roles map and per-conversation transcripts (v0.6.0, with hygiene tooling) (code reads it; Ansible renders and verifies it; default = v0; the transcript sidecar follows it).
2. Sealing and the ledger.
3. Daily digest job with its validator; then weekly, monthly, seasonal, yearly.
4. Alias index, link validator, nightly entity scan, `Registry/Questions`.
5. Un-pause the manager (the operator's decision, a separate step).

## Update 2026-12-10 (operator): agents made after the host was declared; digest alone; by hand
* **Own writers by prefix.** `MANAGER_DIGEST_PREFIX` (daemon) and `DIGEST_PREFIX` (CLI), e.g. `hive-maple` (= the sidecar's `idPrefix`: `<host>-<tenant>`): every writer folder named
  `<prefix>-<agent>` under the transcripts tree is this host's own, so an agent created in conversation is digested with no declared list. Another server's writers have another prefix
  (and a look-alike such as `hive-maplex-bob` does not match) and stay foreign: still listed, never read. Combine with the declared list or use either alone.
* **Digest while the rest of the manager is paused:** `MANAGER_DIGEST_WHEN_PAUSED=1`. The digest is append-only, every line cites a transcript block, and a day with nothing but
  noise (or no transcript) needs no model; the entity, name and judge jobs stay paused.
* **Which machine digests a folder.** With the vault synced between machines, a transcript folder is digested (and moved) only where it holds the marker
  `DIGEST-ON-THIS-MACHINE.txt`, in the live or the archive folder of that writer's day. The transcript writer adds it when it creates a folder; sealing adds it to
  the archive folder. Folders from before the marker are skipped (`unclaimed` in the results) until `node src/cli.mjs digest claim` is run, on one machine per
  writer. The weekly and higher passes run only for writers with a claimed day. Every machine must have `(?d)DIGEST-ON-THIS-MACHINE.txt` in the vault's
  `.stignore`, which Syncthing does not sync; without that line digests stop, no marker is made, and the fix is reported (exit 78, the manager log, a note under
  `Registry/Questions`). Upgrade steps: `upgrading-live-transcripts.md`.
* **Backfill all levels:** `node src/cli.mjs digest full` (same variables as `digest now`) takes every finished day with a transcript, oldest first. After each
  day's daily digest it runs the weekly, monthly, quarterly and yearly passes as of the following morning, so each writes only periods then complete. It stops at
  the first failure and carries on when run again. Stop the manager or timer first: one digester per writer.
* **By hand:** `DIGEST_PREFIX=hive-maple [DIGEST_STATE=<ledger file>] [DIGEST_ZONE=...] node src/cli.mjs digest now [--today YYYY-MM-DD]` runs the nightly pass once and WRITES the digests
  (the other subcommands write nothing). Stop the manager first if `DIGEST_STATE` is the manager's own ledger.
* Also fixed: the modules that found their own directory with `new URL(import.meta.url).pathname` broke on Windows (`C:\C:\...`); they use `fileURLToPath` now (all 9 digest tests ran here).

## Weekly digests (built 2026-12-23, off unless `MANAGER_WEEKLY_DIGEST=1`)
`src/weekly.mjs`, prompt `prompts/weekly.md`. One file per ISO week per writer: `<weekly>/YYYY/Week Beginning YYYY-MM-DD/<writer>.md`, one block per
day: a quoted `## Monday YYYY-MM-DD` header and prose, then `^mon` ... `^sun`. The input is that day's daily digest, never the transcripts; the model
cites daily lines and code links those lines (at most 2 a sentence). Every level cites the level below; only the daily cites transcripts. More selective than the daily: at most 3 sentences and 75 words.
It runs right after the nightly dailies, oldest and newest pending day per writer. Late daily lines are added to the day's block; nothing written is
rewritten. By hand: `cli.mjs weekly due|run|now [--all | --date D]` (`run` writes nothing).

### Monthly (built 2026-12-24, off unless `MANAGER_MONTHLY_DIGEST=1`)
`src/monthly.mjs`, prompt `prompts/monthly.md`. One file per calendar month per writer: `<monthly>/YYYY/YYYY-MM/<writer>.md`, one quoted section per ISO week,
headed `## Week Beginning YYYY-MM-DD` (always the week's Monday) with id `^week-YYYY-MM-DD`. This replaces the Thursday rule for months: a month counts only its
own days, so a week across a boundary has a section in both months under the same name. The input is the week's weekly digest; the model cites its sentences by
number and code links the weekly file and day block. At most 3 sentences and 80 words a section; keep what would still matter a year on. A section is written once
its last day in the month is past and the weekly has caught up; later weekly sentences are added, nothing written is rewritten.
By hand: `cli.mjs monthly due|run --month YYYY-MM|now [--all | --date D]` (`run` writes nothing).

### Quarterly (built 2026-12-24, off unless `MANAGER_QUARTERLY_DIGEST=1`)
`src/quarterly.mjs`, prompt `prompts/quarterly.md`. One file per calendar quarter per writer: `<quarterly>/YYYY/YYYY-Qn/<writer>.md`, one quoted section per month
with id `^january` ... `^december`. The input is the month's monthly digest; code links the monthly file and week sections each sentence came from. At most
5 sentences and 120 words a month. A month is written once it is over and the monthly has nothing left to write for it (in practice on the 1st); later monthly
sentences are added. By hand: `cli.mjs quarterly due|run --quarter YYYY-Qn|now [--all | --date D]` (`run` writes nothing).

### Yearly (built 2026-12-24, off unless `MANAGER_YEARLY_DIGEST=1`)
`src/yearly.mjs`, prompt `prompts/yearly.md`; quarterly and yearly share `src/rollup.mjs`. One file per year per writer: `<yearly>/YYYY/<writer>.md`, one quoted
section per quarter with id `^q1` ... `^q4`, citing the quarterly file's month sections. At most 5 sentences and 150 words a quarter. A quarter is written once it is
over and both levels below have nothing left to write for it (in practice 1 January, April, July and October).

## Entity pages (operator, 2027-01-01; on branch `entity-folders`, not released; replaces the 12-29 records)

* **Digest** (`DIGEST_ENTITIES=1` / `MANAGER_DIGEST_ENTITIES=1`): a daily digest **starts** with `- ENTITY: [[Name]] (Kind) <citations> ^NNN` lines. Higher levels skip them.
* **Pages** (`src/entity-records.mjs`, `src/claims.mjs`): `<entities>/<kind>/<Name>/<Name>.md`. A claim is a quote block (date said, `true from` date if different, the claim), a `Source:` line citing a **daily digest line**, and a vault-unique id `^c-...`. A passing mention makes no page. An existing flat page is used where it is.
* **Replaced claims** move to `<Name> - History.md`, marked `SUPERSEDED by [[<Name>#^c-...]]`. Only a clear change replaces; code refuses a replacement that is true from an earlier date than what it replaces.
* **Long pages** (over 200 lines; `ENTITY_PAGE_LINES`): topics move to `<Name> - <Topic>.md`, listed under `## More`. Code rewrites the block links.
* **Unpicking a mix-up:** cut the claim block from one page and paste it into another (any editor), or `cli.mjs entity-records move --to "David (Chen)" c-...`. The next pass writes a ruling to `Registry/Entity-Rulings.md` (the name, the transcript blocks, the page), rewrites links, and corrects the digest's ENTITY line. Rulings point at transcript blocks, so they hold after digests are regenerated.
* **Two of one name:** pages titled `David` and `David (Chen)`, or sharing an alias, are each asked about; unsure lines become a question in `Registry/Questions`. **While only one page exists, a second person of that name cannot be told apart reliably**: make their page first if you know of one.
* **Order:** `digest full` with `DIGEST_ENTITIES=1` and `ENTITY_RECORDS_STATE` runs, for each day: daily, weekly and higher, then entity pages. Nightly, the designated manager runs the pages once a day (`MANAGER_ENTITY_RECORDS=1`).
* **Regenerating:** stop the manager, move the digest folders aside, use a fresh digest ledger and a fresh records state. For a trial, point the `entities` role at an empty folder so hand-written pages are not mixed in.

## Instance inboxes and conflict merging (operator, 2027-01-01; on branch `inbox-wiki`, not released)

Run per instance: `INSTANCE_ID=<writer id> WIKI_STATE=<file outside the vault> cli.mjs wiki watch` (`WIKI_DEBOUNCE_MIN`, default 10).

* **Own inbox, maildir style:** `<inbox>/<instance>/` quiet for the debounce, then `working/`, then `originals` (unchanged, paragraph ids), then claims on the entity pages citing those paragraphs. A failure leaves the original `pending`, tried again after 30 minutes.
* **Object detection** (`HIVE_VISION_DETECTOR_URL`): `objects.md` beside the image lists labels, confidence and boxes, and a citable `Objects detected:` paragraph goes in the sidecar. A name there is a face match. If no detector answers, the image waits and is retried.
* **Images** (up to 5 MB for the description) are described by `VISION_MODEL` (default `role/vision`), which sends them to that provider; the description is what gets cited. A dropped text's `confidence` and `source` frontmatter reach the digest; a claim less than certain is marked, and never replaces one that is not.
* **Automatic capture** (`WIKI_CAPTURE_DIRS`, comma-separated: a Hermes tenant's `data/cache/images` and `data/cache/documents`): each new file is copied into the inbox; what was there at switch-on is left. `WIKI_OUTBOX_DIRS`: files the agent's tools leave are moved in. No links are followed.
* **The detector saves nothing** unless `HIVE_VISION_DETECTOR_KEEP=1`, which also turns face names on.
* **Folders:** an instance marks its folder with `.instance`; the manager's ingest leaves marked folders alone. Between 03:00 and 06:00 an instance removes its own folder if nothing is waiting.
* **Conflict copies** (entity pages and rulings): the n-th marked folder by name waits n debounces, then merges by code; the same inputs give the same bytes. Added claims are kept, superseded wins, a claim found in two places stays in one, identical wording on a page is joined, free text that differs is kept under `## Conflicting text (check)`. Both versions are copied to `conflict-backups/` beside the state file.
* **Not built:** a model pass over near-duplicate claims or clashing text; PDF and other non-image originals (they wait as `needs-extraction`); merging conflicts in digests; Ansible service.

