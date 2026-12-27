# Search service

One container runs three things (`src/search/service.mjs`): the embedding gateway (`docs/offbox-embeddings.md`), the
qmd HTTP server (BM25 + vector search, rank-fused, no re-ranking), and a loop that runs `qmd update` and `qmd embed`
every `UPDATE_INTERVAL_S` seconds (default 30; cheap when nothing changed). The vault is mounted **read-only**; the
index and qmd config live in a state volume and can be rebuilt at any time.

Seekers and the manager reach it by HTTP on an internal Docker network (`QMD_URL=http://qmd:8181`). The service
container has no internet; its only way out is the optional embedding-tunnel socket.

## Run (what `spike/live.sh` did)
```
docker network create --internal search_net
docker run -d --name search --network search_net --network-alias qmd \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v VAULT:/vault:ro -v STATE/cache:/cache -v STATE/config:/config -v MODELS:/models:ro \
  -e EMBED_LOCAL_MODEL_PATH=/models/hf_ggml-org_embeddinggemma-300M-Q8_0.gguf \
  [-e EMBED_REMOTE_URL=... -e EMBED_REMOTE_SOCKET=... -v ~/embed-tunnel:/tunnel]  # optional off-box embeddings
  -w /app --entrypoint node vault-tools:1 /app/src/search/service.mjs
# a seeker joins both networks: router_down (model) and search_net (search)
docker create --name seeker --network router_down -i ... -e QMD_URL=http://qmd:8181 -e QMD_COLLECTIONS=vault,live vault-tools:1 brief
docker network connect search_net seeker
```
Only the embedding model (about 300 MB) is needed; qmd's query-expansion and re-ranking models are not used.

## How search_vault queries it
One `lex:` (BM25) query per distinctive keyword plus one `vec:` query with the whole question, fused by qmd. qmd
keyword queries require ALL terms, so a multi-word keyword list often returns nothing; one query per keyword gives
OR-like behaviour. Measured on 18 known-answer queries over the Pi docs (hit@1 / MRR): BM25 with all keywords in
one query 8/18, 0.44; vectors only 13/18, 0.77; BM25 + vectors in one query 13/18, 0.78; one BM25 per keyword +
vectors 14/18, 0.84 (`bench/qmd-eval.mjs`). Hits are mapped back to vault notes (stale or archived/superseded notes
and raw transcripts dropped, one row per note) and shown with the lines around the hit so `^block` ids can be cited.
If the service is unreachable, `search_vault` falls back to the built-in scan behind a circuit breaker.

## Inspecting the live index by hand

The service always names its index (`--index vault`) for the HTTP server, `update` and `embed`. A bare `qmd` command in the container
uses qmd's *default* index (`index.sqlite`, an empty config with no collections and the Hugging Face model path), which shows 0 files and
proves nothing. Always say which index you mean: `docker exec search qmd --index vault status` (documents, vectors embedded, pending).

## Ignored by default
the transcripts (the sealed archive), live, inbox and archive folders from the roles map (defaults `Journal/Transcripts/**`, `Journal/Live/**`, `00-Inbox/**`, `Knowledge/_Archive/**`), `.obsidian/**`, `**/original.*` (override with
`QMD_IGNORE`, comma-separated).

## Conversation thread files

The `threads` folder (default `Journal/Threads`) holds per-conversation settings and running summaries written by a harness. They are derived, not evidence: they are not indexed, the vault reader does not see them (so they cannot be searched, read by a briefer or cited), and link tools and lint skip them.

## Live transcripts (always on)

Messages are written to the `live` folder (default `Journal/Live`). Each update cycle mirrors the live files that have not changed for `QMD_LIVE_QUIET_S` seconds (default 300) into `/cache/live-transcripts` and indexes them as the qmd collection `live`; the seeker/API default is `QMD_COLLECTIONS=vault,live`. Briefers may cite live blocks. When a day is digested its files are moved to the `transcripts` folder first, so the digest cites the archive, and they leave the index.

## The transcript archive on a debounce (opt-in, `QMD_TRANSCRIPTS=1`)

Off by default. When on, each update cycle first mirrors every transcript file that has **not changed for `QMD_TRANSCRIPT_QUIET_S` seconds (default 300)** into `/cache/stable-transcripts` (same vault-relative path, mtime kept, copied through a `.part` file), and qmd gets a second collection, `transcripts`, over that mirror. A file that is still being written is never indexed half-way; a file that keeps growing is re-indexed once per quiet spell; a deleted source disappears from the mirror and the index. The vault stays read-only and the mirror is rebuildable. To search it, give the seeker/API `QMD_COLLECTIONS=vault,transcripts` (the transcripts folder is then no longer excluded from results).

Not changed on purpose: the briefing validator still rejects a citation of a raw transcript ("cite the digest or knowledge page instead"), so a briefer that finds a transcript hit must cite the digest that cites it. Whether briefers may cite transcript blocks directly is a policy decision (see `docs/manager-and-seeker.md`, "Transcripts are still excluded"). CPU embedding is slow (the spare took a while for 12 chunks); a transcript backlog will take time to embed.
