#!/bin/sh
# Smoke test of a built image (no network, no model): every entrypoint's code loads, qmd runs, the CPU runtime loads.
# Usage: docker run --rm --entrypoint sh IMAGE /app/docker/smoke.sh   (copied into the image at /app/docker/)
set -e
cd /app
node --input-type=module -e "await import('@earendil-works/pi-coding-agent'); await import('typebox'); console.log('pi sdk + typebox load')"
node --input-type=module -e "
for (const f of ['src/vault.mjs','src/briefing/brief.mjs','src/manager/manager.mjs','src/manager/compile.mjs','src/search/qmd.mjs','src/search/service.mjs','src/embed/start.mjs','src/embed/worker.mjs']) await import('/app/'+f);
console.log('all entrypoint modules import')"
qmd --version
node --input-type=module -e "
import fs from 'node:fs';
import { execSync } from 'node:child_process';
const root = execSync('npm root -g').toString().trim() + '/@tobilu/qmd/node_modules/sqlite-vec/index.mjs';
const m = await import(root);                 // fails with 'Cannot find package sqlite-vec-<platform>' when the platform package is missing
fs.accessSync(m.getLoadablePath());
console.log('sqlite-vec extension present:', m.getLoadablePath());"
cat > /tmp/rt.mjs <<'JS'
const { getLlama } = await import("/app/node_modules/node-llama-cpp/dist/index.js"); // absolute: ESM resolves relative to this file
const l = await getLlama({ gpu: false });
console.log("cpu runtime loads; math cores:", l.cpuMathCores);
JS
node /tmp/rt.mjs
git --version
