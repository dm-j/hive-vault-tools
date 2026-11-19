# Slow, rarely rebuilt base: Node + qmd with the CPU runtime only (no CUDA/Vulkan/other-platform binaries).
# Built once per host by hive-infra (role hive_vault_host) and distributed as a tarball. Pinned by digest and version.
# The tag carries a recipe revision (hive_vault_tools_qmd_base_rev in hive-infra): bump it when this file changes.
#   docker build -f docker/qmd-base.Dockerfile -t hive-vault-qmd-base:2.9.0-r3 .
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
ARG PLATFORM_PKG=linux-x64
# sqlite-vec (qmd's vector store) loads its binary from a per-platform package that is only an OPTIONAL dependency. With
# --omit=optional (which keeps the other platforms' and the GPU runtimes' binaries out) npm drops it even when it is named on the
# command line, and then qmd can store no embedding at all (every `qmd embed` fails). Installing it as its own global package fixes
# that without pulling the optional tree back in: Node finds it by walking up to the global node_modules. docker/smoke.sh proves it.
# The version must equal the sqlite-vec version qmd resolves.
ARG SQLITE_VEC_VERSION=0.1.9
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
RUN npm install -g --omit=optional @tobilu/qmd@2.9.0 \
 && npm install -g --no-audit --no-fund sqlite-vec-${PLATFORM_PKG}@${SQLITE_VEC_VERSION} \
 && cd "$(npm root -g)/@tobilu/qmd" \
 && npm install --no-save --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund @node-llama-cpp/${PLATFORM_PKG}@3.22.3 \
 && npm cache clean --force && rm -rf /root/.npm
ENV XDG_CACHE_HOME=/cache XDG_CONFIG_HOME=/config
