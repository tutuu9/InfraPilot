# syntax=docker/dockerfile:1
# Runs Claude CLI and Codex CLI with every tool switched off. The context is the repository root.
FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/ai-runner/package.json apps/ai-runner/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter "@infrapilot/ai-runner..." --filter infrapilot
COPY packages/contracts packages/contracts
COPY apps/ai-runner apps/ai-runner
RUN pnpm --filter "@infrapilot/ai-runner..." run build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --filter @infrapilot/ai-runner deploy --legacy --prod --store-dir /pnpm/store /out

FROM node:24-bookworm-slim
# Pinned: a new version may bring new tools or flags, so an update means running the probe again.
ARG CLAUDE_VERSION=2.1.355
ARG CODEX_VERSION=0.177.3
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn* \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production HOME=/home/node CLAUDE_CONFIG_DIR=/home/node/.claude RUNNER_HOST=0.0.0.0 RUNNER_PORT=8090
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules node_modules
COPY --from=build /out/dist dist
RUN mkdir -p /home/node/.claude /home/node/.codex && chown -R node:node /home/node
USER node
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:8090/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
