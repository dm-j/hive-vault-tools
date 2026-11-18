# Slow, rarely rebuilt base: Node + qmd (compiles node-llama-cpp natively, ~15 min on this CPU).
#   docker build -f docker/qmd-base.Dockerfile -t vault-qmd-base:2.9.0 .
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ cmake && rm -rf /var/lib/apt/lists/*
RUN npm install -g @tobilu/qmd@2.9.0
ENV XDG_CACHE_HOME=/cache XDG_CONFIG_HOME=/config
