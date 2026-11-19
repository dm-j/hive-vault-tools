# Text and file-name hygiene (design 2026-11-19; sections 1, 3 and 4 built in v0.6.0: `src/hygiene.mjs`, `src/lint.mjs`)

Built: the normaliser (`normalizeText`, exempting front matter, code and quote blocks), the name checks (`checkName`, `foldKey`,
`findNameProblems`, `clashingSibling`), the tolerant transcript reader, and `node src/lint.mjs text|names <vault> [--write] [--map file]`
(`text --write` never touches the transcripts, originals or inbox folders of the roles map; `names` is read-only and exits 2 on a
collision or an illegal name, typographic names are warnings). Not yet: writers' validators with the digest jobs, the outgoing-message
filter, the `hive verify` check, the manager's maintenance pass.

Why: typographic punctuation confuses the operator and the agents (an em dash looks like a hyphen, models produce them constantly), breaks
parsers and links, and file names that differ only by case or by look-alike characters break on case-insensitive and Unicode-normalising
file systems (Windows and macOS peers over Syncthing). The vault may live on either kind of file system, so the rule is: **no name may
be ambiguous on the stricter one**.

## What the test vault contains (2026-11-19, read-only scan, 1876 Markdown files)

| Character | Occurrences | Files |
|---|---|---|
| em dash U+2014 | 16,821 | 544 |
| en dash U+2013 | 1,590 | 225 |
| non-breaking hyphen U+2011 | 645 | 28 |
| curly quotes | 1,387 | 104 |
| ellipsis U+2026 | 222 | 66 |
| no-break space U+00A0 | 535 | 15 |
| zero-width, BOM, soft hyphen | 14 | 5 |
| minus sign U+2212 | 14 | 3 |
| bidirectional controls | 0 | 0 |

295 file or folder names contain an em dash. No two names in one folder differ only by case or Unicode form (0 collisions today).

## 1. One deterministic normaliser

A small library and CLI in the vault tooling, no model, no network, one table, tested. Default mapping:
* em dash and en dash and figure dash and horizontal bar: with spaces around it or between words, ` - `; between digits (a range), `-`
* minus sign, non-breaking hyphen, other hyphen look-alikes: `-`
* curly single and double quotes: `'` and `"`; ellipsis: `...`
* no-break and other exotic spaces: a plain space
* zero-width characters, BOM, soft hyphen: removed
* bidirectional controls and other invisible format characters: removed AND reported (they can hide instructions or reorder text)
* Unicode form: NFC

The table is data (per deployment), documented, and every run reports counts per rule and per file. Dry run is the default.

## 2. Where it applies, by boundary (evidence is never rewritten)

* **File and folder names, link targets, writer ids: always.** Names are identity; they must be the same on every file system.
* **Text the system or a model WRITES into the vault** (digests, entity pages, compiled knowledge, anything under the manager's roles): normalised
  by the writer's deterministic validator before the write, like the briefer's output check. Quoted evidence (`> ` blocks, code, front
  matter ids) is exempt so a quotation stays verbatim. The prompts also say not to use them; the filter is the backstop.
* **An agent's outgoing messages**: a per-group backstop filter in the agent runner before the message is queued, so what the user reads
  and what the transcript records are the same text, plus one line in the agent's base prompt. Per-group setting (default on).
* **Evidence is untouched**: transcripts, originals, and imported legacy records are immutable. For the operator's convenience the
  existing legacy notes that are adopted as human-owned pages can be normalised on request (`--write`, with a report, and the manager's
  git history as the undo); the first measured use is the 295 names and 544 files above.
* **A tolerant reader**: where we PARSE text that a person may have typed (transcript headers and similar), accept the look-alike
  separators on input and write only the canonical one. (A header typed with an em dash instead of ` - ` should not stop a parse.)

## 3. File-name portability rules (checked, not just recommended)

A name is acceptable only if, on the stricter of the two kinds of file system, it is unambiguous:
1. **No case or Unicode-fold collisions** in one folder (NFC plus case-folding): `Notes.md` and `notes.md` cannot both exist.
2. **No look-alike pairs**: names that become equal after the normaliser's mapping (a hyphen name and an em-dash name) are collisions too.
3. NFC form; no trailing space or dot; no Windows-reserved names (CON, PRN, AUX, NUL, COM1 to 9, LPT1 to 9); none of `< > : " | ? * \`, no
   control characters; each name under 200 bytes and the whole path under 240 characters.
4. Applies to every writer: the manager, the transcript sidecar, the digest jobs, imports. Before a write, the writer checks the target
   folder for a fold-equal sibling and refuses or picks a deterministic suffix (never silently overwriting or creating a twin).

## 4. Tools and checks

* `vault-lint text` (counts by rule, per file) and `vault-lint names` (collisions and non-portable names), read-only, run by hand.
* `hive verify` runs `names` over the vault and fails on a collision or an illegal name (typographic characters in names are a
  warning until the existing 295 are dealt with, then an error).
* The manager's maintenance pass runs both and opens a question in `Registry/Questions/` for each finding it will not fix by itself.
* Syncthing: case collisions are the dangerous ones (the second file is silently renamed on a case-insensitive peer); the name check
  exists to prevent them before they sync.

## 5. Build order

The normaliser and `vault-lint` first (small, standalone, immediately useful on the legacy vault), then the writers' validators with the
digest jobs, then the outgoing-message filter and the base-prompt line, then the verify check.
