# Fast layer on top of the qmd base: our code (manager, seeker, embedding gateway) and Pi.
ARG BASE=vault-qmd-base:2.9.0
FROM ${BASE}
WORKDIR /app
COPY package.json ./
RUN npm install --ignore-scripts --omit=dev && npm cache clean --force
# the gateway's CPU fallback reuses qmd's own node-llama-cpp (same native build, same GGUF loader)
RUN ln -s "$(npm root -g)/@tobilu/qmd/node_modules/node-llama-cpp" /app/node_modules/node-llama-cpp
COPY src ./src
COPY prompts ./prompts
COPY templates ./templates
# Neutral cwd: nothing here for Pi to discover (no AGENTS.md, no .pi/)
WORKDIR /work
ENV VAULT_ROOT=/vault
ENTRYPOINT ["node", "/app/src/cli.mjs"]
