FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json ./
RUN npm install --ignore-scripts --omit=dev && npm cache clean --force
COPY src ./src
COPY prompts ./prompts
# Neutral cwd: nothing here for Pi to discover (no AGENTS.md, no .pi/)
WORKDIR /work
ENV VAULT_ROOT=/vault
ENTRYPOINT ["node", "/app/src/cli.mjs"]
