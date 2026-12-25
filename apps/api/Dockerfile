# syntax=docker/dockerfile:1
# API and worker share this image; the worker runs "node dist/worker.js". The context is the repository root.
FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter "@infrapilot/api..." --filter infrapilot
COPY packages/contracts packages/contracts
COPY apps/api apps/api
RUN pnpm --filter "@infrapilot/api..." run build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --filter @infrapilot/api deploy --legacy --prod --store-dir /pnpm/store /out

FROM node:24-bookworm-slim
# npm is only needed to build; without it there is less to patch in the running image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules node_modules
COPY --from=build /out/dist dist
COPY --from=build /out/migrations migrations
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
