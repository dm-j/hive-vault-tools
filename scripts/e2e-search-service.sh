#!/usr/bin/env bash
# Integration test: the search service on an internal network (no model in the container; embeddings from the
# host worker socket) plus a seeker briefing through it. Superseded for deployment by the hive_vault_search role,
# kept as a smoke test. Run as the tenant; needs the hive-vault image, the vault fixtures, a request JSON,
# and /var/lib/hive-embed/<tenant>/embed.sock (host mode).
export XDG_RUNTIME_DIR=/run/user/$(id -u)
cd ~/spike
cleanup() { docker rm -f search seeker >/dev/null 2>&1; docker network rm search_net >/dev/null 2>&1; }
cleanup; rm -rf search-state; mkdir -p search-state/cache search-state/config
(cd app2 && docker build -q -t vault-tools:1 . | tail -1)
docker network create --internal search_net >/dev/null
# NO model mounted, NO EMBED_LOCAL_MODEL_PATH: the CPU backend is the host worker's socket.
docker run -d --name search --network search_net --network-alias qmd --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v $PWD/vault2:/vault:ro -v $PWD/search-state/cache:/cache -v $PWD/search-state/config:/config -v /var/lib/hive-embed/nanotest:/embed \
  -e EMBED_LOCAL_SOCKET=/embed/embed.sock -e UPDATE_INTERVAL_S=15 -w /app --entrypoint node vault-tools:1 /app/src/search/service.mjs >/dev/null
echo "waiting for the first index+embed cycle (embeddings come from the HOST worker)..."
for i in $(seq 1 120); do docker logs search 2>&1 | grep -q '"cycle":true' && break; sleep 2; done
docker logs search 2>&1 | grep -E 'listening|warmed|cycle|"backend"' | cut -c1-200 | head -8
echo "--- gateway health inside the container"
docker exec search node -e "fetch('http://127.0.0.1:8191/health').then(r=>r.json()).then(h=>console.log(JSON.stringify({cpu:h.cpu, stats:h.stats})))"
echo "--- memory of the search container's processes (this container holds NO model)"
docker exec -i search node - < /tmp/mem.js
echo "--- briefing through qmd, whose embeddings are computed by the host worker"
docker create --name seeker --network router_down -i --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp -v $PWD/vault2:/vault:ro \
  -e QMD_URL=http://qmd:8181 -e QMD_COLLECTIONS=vault -e ROUTER_URL=http://prefixrouter:8787 vault-tools:1 brief >/dev/null
docker network connect search_net seeker
docker start -a -i seeker < req1.json 2>seeker.err | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('markdown') or str(d))[:420]); print('...'); print('meta:', {k:d.get(k) for k in ('ok','toolCalls','submits','ms','search')})"
cleanup
