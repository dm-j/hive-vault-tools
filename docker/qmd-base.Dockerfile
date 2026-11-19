# Slow, rarely rebuilt base: Node + qmd with the CPU runtime only (no CUDA/Vulkan/other-platform binaries).
# Built once per host by hive-infra (role hive_vault_host) and distributed as a tarball. Pinned by digest and version.
#   docker build -f docker/qmd-base.Dockerfile -t hive-vault-qmd-base:2.9.0 .
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
ARG PLATFORM_PKG=linux-x64
# --omit=optional keeps the other platforms' and the GPU runtimes' binaries out, but it also drops sqlite-vec's own platform package
# (an optional dependency), and without it qmd cannot store a single embedding: install the one for this platform explicitly.
# The version must equal the sqlite-vec version qmd resolved (docker/smoke.sh proves the extension loads).
ARG SQLITE_VEC_VERSION=0.1.9
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
RUN npm install -g --omit=optional @tobilu/qmd@2.9.0 \
 && cd "$(npm root -g)/@tobilu/qmd" \
 && npm install --no-save --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund @node-llama-cpp/${PLATFORM_PKG}@3.22.3 sqlite-vec-${PLATFORM_PKG}@${SQLITE_VEC_VERSION} \
 && npm cache clean --force && rm -rf /root/.npm
ENV XDG_CACHE_HOME=/cache XDG_CONFIG_HOME=/config
