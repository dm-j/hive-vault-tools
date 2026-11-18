# Off-box embeddings (optional)

The embedding gateway (`src/embed/`) sits between qmd and the embedding backends. qmd talks to it as if it were a
remote OpenAI-compatible embeddings server; the gateway tries the **off-box server first** and falls back to the
**CPU model** when the box is unreachable. A circuit breaker stops it hammering a dead box.

## Rules that keep the index correct
- **Same model on both sides.** The box must serve the same embedding model as the CPU fallback (default
  `embeddinggemma-300m`). The gateway proves this at first contact (and after each recovery) with a canary: fixed test
  strings must give cosine >= 0.95 on both. If not, the box is refused and `/health` says why. A bigger model on the
  box cannot be mixed with the CPU one; use `EMBED_FALLBACK=none` for that (keyword-only search while the box is away).
- **Vectors are unit-normalized** by the gateway, whichever backend produced them.
- **Warm-up and recovery.** The gateway loads the CPU model and runs the canary at startup (so the first request does
  not pay for it), and repeats the canary whenever the box comes back after an outage (it may have been rebuilt with a
  different model).

## Measured (qmd 2.9.0 against the gateway, offline, CPU-only host, 11 short notes)
- qmd sent all 11 chunks in one request. Short pages embed on CPU at about 0.3 s each (the 3 s figure is for
  900-token chunks), so the fallback covers normal indexing of compiled pages, not just queries.
- Box stopped: the breaker opened after 2 failures, a new page was embedded on CPU in about 1 s, a semantic query was
  embedded on CPU in 70 ms and found the new page. Box restarted: one probe after the open time closed the breaker.
- Vectors from both backends live in one index; qmd sees a single embedding space.
- The e2e harness (`spike/e2e.sh`) used a CPU-bound stand-in for the box, so its cold starts (8 to 12 s) are an artifact
  of the stand-in, not of a real GPU box.
- qmd result URIs carry a `?index=<name>` suffix when a named index is used; strip it when mapping hits to vault paths.
- **CPU fallback is for what fits.** CPU is about 3 s per 900-token chunk. A batch that cannot finish inside the time
  budget (`EMBED_BUDGET_MS`, default 25 s, below qmd's 30 s limit) gets `503` + `Retry-After`, and qmd retries later.
  Queries (one short input) always fit, so search keeps working.

## The box (HTTPS over Tailscale, tailnet-only)
1. Run an OpenAI-compatible embedding server bound to **localhost only**. Examples: Ollama (`ollama pull
   embeddinggemma`; endpoint `/v1/embeddings`, model name `embeddinggemma:300m`), llama.cpp `llama-server --embeddings
   --api-key ...`, vLLM, TEI, or `src/embed/reference-server.mjs`.
2. Admin console -> DNS -> enable **HTTPS Certificates** (one time).
3. `tailscale serve --bg --https=443 http://127.0.0.1:11434` (not `funnel`: funnel is public). The URL is then
   `https://<box>.<tailnet>.ts.net/v1`. Certificates renew automatically.
4. Authentication: Ollama has no API key; rely on a Tailscale ACL that lets only the host reach `<box>:443`. Servers
   that support `--api-key` get defence in depth: set `EMBED_REMOTE_API_KEY_FILE`.
5. Privacy note: Tailscale-issued certificates appear in public Certificate Transparency logs, which reveals the
   machine and tailnet name (not traffic). To avoid that, use a private CA and set `EMBED_REMOTE_CA_FILE`.

## The single hole: a Unix socket (container has `--network none`)
Host-side forwarder, as the tenant's user (`~/embed-tunnel/` is under the home, NOT under `/run`: the rootless Docker
daemon sees a stale copy of `/run` taken at its start). It relays raw bytes to ONE destination fixed in the unit.

`~/.config/systemd/user/embed-tunnel.socket`
```
[Socket]
ListenStream=%h/embed-tunnel/embed.sock
SocketMode=0600
[Install]
WantedBy=sockets.target
```
`~/.config/systemd/user/embed-tunnel.service`
```
[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd --exit-idle-time=5min <box>.<tailnet>.ts.net:443
PrivateNetwork=no
```
Gateway container: `--network none -v ~/embed-tunnel:/tunnel` (mount the directory, not the file) and
`EMBED_REMOTE_URL=https://<box>.<tailnet>.ts.net/v1  EMBED_REMOTE_SOCKET=/tunnel/embed.sock`. The TLS handshake and
hostname check happen inside the gateway, so the forwarder only sees encrypted bytes, and the API key is sent only
after the certificate verifies.

## Configuration (environment)
| Variable | Meaning | Default |
|---|---|---|
| `EMBED_SPACE_ID` | model name qmd uses (the "vector space") | `hive-embed-v1` |
| `EMBED_REMOTE_URL` | off-box base URL (optional) | none: CPU only |
| `EMBED_REMOTE_SOCKET` | Unix socket relayed to the box | direct connection |
| `EMBED_REMOTE_API_KEY` / `_FILE` | bearer key (file preferred) | none |
| `EMBED_REMOTE_CA_FILE` | private CA PEM | system roots |
| `EMBED_REMOTE_MODEL` | model name sent to the box | `EMBED_SPACE_ID` |
| `EMBED_LOCAL_MODEL_PATH` | GGUF for the CPU fallback | none |
| `EMBED_FALLBACK` | `cpu` or `none` | `cpu` |
| `EMBED_REMOTE_TIMEOUT_MS`, `EMBED_BUDGET_MS` | per-call timeout, per-request budget | 8000, 25000 |
| `EMBED_BREAKER_FAILURES`, `_OPEN_MS`, `_MAX_OPEN_MS` | breaker | 3, 30000, 600000 |
| `EMBED_CANARY_MIN_COSINE` | model-match threshold | 0.95 |

`GET /health` on the gateway shows breaker state, counts, and the box's host and model (never the key). Logs contain
counts and timings only, never text.
