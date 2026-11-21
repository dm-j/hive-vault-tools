# Embedding modes: in the user's account, or a shared host service

Semantic search needs an embedding model. This server has a weak processor (4 math cores) and no GPU, so the choice
of WHERE the CPU model runs is a real trade-off between privacy and cost. It is set per deployment (Linux user), in
the inventory, not globally.

| | `user` (default) | `host` |
|---|---|---|
| Where the model runs | inside the deployment's own search container, in the tenant's account | one shared process on the host, run by `hive-host` |
| Whose process sees the note text | the tenant's own | **a host process outside the tenant's account** |
| Private RAM per deployment | about 330 MB (the weights, about 320 MB, are a shared read-only file in both modes) | about 100 to 150 MB |
| CPU contention | each tenant embeds when it wants; they fight over 4 cores | one queue, round-robin per input, per-tenant queue caps |
| Failure domain | the tenant's own | one service for all `host` tenants (systemd restarts it) |
| Setup | `EMBED_LOCAL_MODEL_PATH` | `EMBED_LOCAL_SOCKET` (a socket only that tenant can reach) |

## The privacy drawback of `host` mode (read this)

In `host` mode the text of every note chunk a `host`-mode tenant indexes or searches is processed by one process, run
by the host service user, outside that tenant's account. **The operator (root) can read that text in transit**, by
reading the process's memory, attaching a debugger, swapping the worker for a different one, or watching the sockets.
A tenant cannot verify any of this from inside their account.

What we do to reduce accidents (none of it stops a determined operator):
- the worker has no network at all (`PrivateNetwork=yes`, `AF_UNIX` only), so a bug or a compromise of the worker
  cannot send text anywhere;
- one socket per tenant, created by systemd, owned by that tenant, mode 0600: tenants cannot reach each other's
  socket, and the worker knows who is asking;
- no stored text, and logs hold counts and timings only (a test checks this); no core dumps; the code is pinned to a
  commit and root-owned;
- `host` is an explicit opt-in per deployment, and `scripts/hive verify` fails if a `user`-mode deployment has a
  socket to the worker or a `host`-mode one lacks its socket.

So: use `host` only for tenants whose note text you are comfortable having the operator able to read. The default is
`user`. This is the same trust boundary as the operator having root on the host; it is simply NOT the "operator-blind"
design we want for tenants who are friends and family. That is why this mode is a stopgap, not the answer.

The same applies to **off-box embeddings** (`docs/offbox-embeddings.md`): the capable box is the operator's, so text
sent there is operator-visible. Treat the off-box URL as a per-tenant opt-in, off by default for tenants other than
the operator. The shared worker never forwards text off the host.

## Why this exists, and what a better long-term solution looks like

The cost comes from this hardware: roughly 1 s per 250-token chunk on CPU, about 330 MB of private RAM per loaded
model, and four cores to share. Options that remove the need to trade privacy for cost:
1. **A much cheaper embedding model.** Static or distilled models (tens of MB, milliseconds per chunk) make the
   `user` mode nearly free in RAM and CPU, and sharing unnecessary. The cost is retrieval quality, which has to be
   measured on real notes. This is the most promising local fix.
2. **A faster accelerator on this host** (a small GPU or NPU): embedding becomes about 10x cheaper, so every tenant can
   afford its own model.
3. **A capable box owned by the tenant**, reached over their own tailnet (the off-box path, per tenant): best privacy,
   the tenant's text never touches operator hardware.
4. **Keyword-only search** for tenants who want no embeddings at all (BM25 still works well on names and identifiers).
5. Confidential computing (a trusted execution environment) would let a shared service be blind even to the operator,
   but it is not available on this hardware.

## Configuration
`EMBED_LOCAL_MODEL_PATH` (in-process) and `EMBED_LOCAL_SOCKET` (host worker) are mutually exclusive; the gateway
refuses to start with both. Worker environment: `EMBED_LOCAL_MODEL_PATH` (the GGUF), `WORKER_MAX_QUEUED` (inputs queued
per tenant, default 256), `EMBED_BUDGET_MS` (per-request deadline, default 25000), `WORKER_IDLE_UNLOAD_S` (free the
model's working memory after this idle time, default 600). Sockets come from systemd (`LISTEN_FDS`/`LISTEN_FDNAMES`
carry the tenant names), or `WORKER_SOCKETS=a=/path/a.sock,b=/path/b.sock` for development.

## Background warming has its own timeout

Bulk indexing on CPU computes chunks in the background in small groups (`EMBED_WARM_GROUP`, default 2) and remembers each vector by content. That path is not on any caller's clock, so its per-group timeout is separate from the interactive budget (`EMBED_BUDGET_MS`, 25 s): `EMBED_WARM_TIMEOUT_MS`, default 180000. With one shared timeout, a group that took 26 s on a busy CPU was computed, thrown away and computed again, and the index never finished (seen 2026-11-19, fixed in v0.6.4).

## Interactive requests go first

The warm-up path marks its requests `x-embed-priority: background`. The host worker takes a tenant's interactive inputs (briefing and search queries) before any queued background inputs, so a query waits for at most the one input already being computed, not behind a queue of warm-up work (briefings timed out at 25 s during bulk indexing, seen 2026-11-20; fixed in v0.6.5). Background requests have their own server-side deadline (180 s).
