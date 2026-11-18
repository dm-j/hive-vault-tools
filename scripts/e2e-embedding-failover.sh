#!/usr/bin/env bash
# Integration test: qmd 2.9.0 embedding through the gateway, with a switchable stand-in for the off-box embedder.
# Proves: off-box embedding, circuit breaker opening on an outage, CPU fallback, recovery, one vector space.
# Run as the tenant that owns a rootless Docker, from a directory laid out as the paths below describe
# (it was written as a spike; adjust MODELS/qmd/ corpus paths to your layout). Needs the hive-vault image
# (tag vault-tools:1 here: replace with hive-vault:<commit>) and the embedding model GGUF.
export XDG_RUNTIME_DIR=/run/user/$(id -u)
cd ~/spike
M=hf_ggml-org_embeddinggemma-300M-Q8_0.gguf
MODELS=$PWD/qmd/cache/qmd/models
step() { echo; echo "######## $* [t=${SECONDS}s]"; }
health() { docker exec gw node -e "fetch('http://127.0.0.1:8191/health').then(r=>r.json()).then(h=>console.log(JSON.stringify({breaker:h.remote?.breaker?.state, incompatible:h.remote?.incompatible, via:h.remote?.via, cpuReady:h.cpu?.ready, stats:h.stats, lastError:h.remote?.breaker?.lastError})))" 2>&1; }
Q() { docker run --rm --network embtest -e XDG_CACHE_HOME=/cache -e XDG_CONFIG_HOME=/config -v $PWD/qmd/cache:/cache -v $PWD/qmd/config:/config -v $PWD/qmd/corpus:/corpus:ro --entrypoint qmd vault-tools:1 --index e2e "$@" 2>&1 | grep -v -E "^\s*$|GPU acceleration"; }
cleanup() { docker rm -f remote gw >/dev/null 2>&1; docker network rm embtest >/dev/null 2>&1; }
cleanup; rm -f qmd/cache/qmd/e2e.sqlite* ; rm -f qmd/corpus/fixtures-vault/Knowledge/Topics/Dentist.md
mkdir -p qmd/config/qmd
cat > qmd/config/qmd/e2e.yml <<'YML'
models:
  embed: "http://gw:8191/v1#hive-embed-v1"
collections:
  vault:
    path: /corpus/fixtures-vault
    pattern: "**/*.md"
YML
docker network create --internal embtest >/dev/null
docker run -d --name remote --network embtest -w /app -v $MODELS:/models:ro -e EMBED_LOCAL_MODEL_PATH=/models/$M -e EMBED_SERVER_KEY=testkey -e EMBED_PORT=8192 --entrypoint node vault-tools:1 /app/src/embed/reference-server.mjs >/dev/null
docker run -d --name gw --network embtest -w /app -v $MODELS:/models:ro -e EMBED_LOCAL_MODEL_PATH=/models/$M \
  -e EMBED_REMOTE_URL=http://remote:8192/v1 -e EMBED_REMOTE_API_KEY=testkey -e EMBED_SPACE_ID=hive-embed-v1 \
  -e EMBED_REMOTE_TIMEOUT_MS=20000 -e EMBED_BREAKER_FAILURES=2 -e EMBED_BREAKER_OPEN_MS=8000 -e EMBED_BUDGET_MS=25000 \
  --entrypoint node vault-tools:1 /app/src/embed/main.mjs >/dev/null
sleep 3; docker logs gw 2>&1 | tail -2

step "1. index with the off-box embedder up"
Q update | tail -2
s=$SECONDS; Q embed | tail -3; echo "embed took $((SECONDS-s))s"; health

step "2. semantic query, box up (typed vec: query, no rerank, no local models)"
s=$SECONDS; Q query "vec: who handles rebooking the radiology appointment" --no-rerank --json -n 2 | python3 -c "
import sys,json
t=sys.stdin.read(); i=t.find('[')
try:
  for r in json.loads(t[i:]): print(r['score'], r['file'])
except Exception: print(t[:300])"; echo "query took $((SECONDS-s))s"; health

step "3. box DOWN; a new document arrives; index it"
docker stop remote >/dev/null
printf -- '---\nid: top-dentist\nkind: topic\ntitle: Dentist\nstatus: active\n---\n# Dentist\n\nCheck-up with Dr Patel on 9 January at 14:30. Bring the insurance card. ^dn1\n' > qmd/corpus/fixtures-vault/Knowledge/Topics/Dentist.md
Q update | tail -1
s=$SECONDS; Q embed | tail -3; echo "embed took $((SECONDS-s))s"; health

step "4. semantic query during the outage (query embedded on CPU in the gateway)"
s=$SECONDS; Q query "vec: when is my teeth check-up" --no-rerank --json -n 2 | python3 -c "
import sys,json
t=sys.stdin.read(); i=t.find('[')
try:
  for r in json.loads(t[i:]): print(r['score'], r['file'])
except Exception: print(t[:300])"; echo "query took $((SECONDS-s))s"; health

step "5. box back; wait past the breaker's open time; query again"
docker start remote >/dev/null; sleep 12
s=$SECONDS; Q query "vec: who handles rebooking the radiology appointment" --no-rerank --json -n 1 | python3 -c "
import sys,json
t=sys.stdin.read(); i=t.find('[')
try:
  for r in json.loads(t[i:]): print(r['score'], r['file'])
except Exception: print(t[:300])"; echo "query took $((SECONDS-s))s"; health

step "gateway log (metadata only: counts, backend, ms)"
docker logs gw 2>&1 | grep -v listening | tail -25
cleanup; rm -f qmd/corpus/fixtures-vault/Knowledge/Topics/Dentist.md
echo; echo "DONE [t=${SECONDS}s]"
