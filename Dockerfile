# The application image: manager, seeker, search service, embedding gateway. One image, several entrypoints.
# Fast layer on the qmd base. Reproducible: lockfile install, no network at run time.
ARG BASE=hive-vault-qmd-base:2.9.0-r2
FROM ${BASE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force && rm -rf /root/.npm
# the gateway's in-process CPU backend reuses qmd's own node-llama-cpp (same native build, same GGUF loader)
RUN ln -s "$(npm root -g)/@tobilu/qmd/node_modules/node-llama-cpp" /app/node_modules/node-llama-cpp
COPY src ./src
COPY prompts ./prompts
COPY templates ./templates
COPY docker/smoke.sh ./docker/smoke.sh
# Neutral cwd: nothing here for Pi to discover (no AGENTS.md, no .pi/)
WORKDIR /work
ENV VAULT_ROOT=/vault
ENTRYPOINT ["node", "/app/src/cli.mjs"]
