# syntax=docker/dockerfile:1.7
#
# INRENT multi-target image. Build one service at a time:
#   docker build --target gateway -t inrent/gateway .
#   docker build --target worker  -t inrent/worker  .
#   docker build --target console -t inrent/console .
#   docker build --target web     -t inrent/web     --build-arg NEXT_PUBLIC_APP_URL=https://inrent.ai --build-arg NEXT_PUBLIC_API_BASE_URL=https://api.inrent.ai/v1 .
#   docker build --target migrate -t inrent/migrate .
#
# No secrets are baked into images: all configuration is supplied at runtime. The one build
# argument every service image takes is INRENT_RELEASE, the git commit it is built from (the
# deploy passes it; see scripts/lib/compose-remote.sh); without it the image reports "dev".
# Services handle SIGTERM themselves (graceful drain); run with an init process
# (`docker run --init`, compose `init: true`) to reap zombies.

ARG NODE_VERSION=22-bookworm-slim

# ── Runtime: Node + OpenSSL (Prisma), no pnpm ────────────────────────────────
# The service images start from here, so build tooling (pnpm and its dependencies in the corepack
# cache) never ships in them. Only the build stages and the migrate job need pnpm.
FROM node:${NODE_VERSION} AS runtime
# Prisma's query engine needs libssl 3 (absent from -slim images).
RUN if ! ls /usr/lib/*-linux-gnu/libssl.so.3 >/dev/null 2>&1; then \
      apt-get update \
      && apt-get install -y --no-install-recommends libssl3 ca-certificates \
      && rm -rf /var/lib/apt/lists/*; \
    fi
# npm ships with the Node image but nothing here runs it (services start with node, builds use
# pnpm through corepack); removing it keeps its bundled dependencies (e.g. cross-spawn, CVE-2026-137199)
# out of every image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
ENV NEXT_TELEMETRY_DISABLED=1

# ── Base: runtime + pnpm (build stages, migrate) ─────────────────────────────
FROM runtime AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NEXT_TELEMETRY_DISABLED=1 \
    TURBO_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /repo

# ── Dependencies (cached on the lockfile) ────────────────────────────────────
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch --frozen-lockfile

FROM deps AS source
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --offline --frozen-lockfile

# ── Gateway ──────────────────────────────────────────────────────────────────
FROM source AS build-gateway
RUN pnpm --filter @inrent/gateway build \
 && pnpm --filter @inrent/gateway deploy --legacy --prod /out \
 && cp -r packages/db/prisma /out/prisma \
 && cd /out && /repo/packages/db/node_modules/.bin/prisma generate --schema prisma/schema.prisma

FROM runtime AS gateway
ENV NODE_ENV=production INRENT_ENV=production GATEWAY_PORT=8080
WORKDIR /app
COPY --from=build-gateway --chown=node:node /out /app
USER node
EXPOSE 8080
# The release commit, reported by the health endpoints and in logs (packages/observability
# release.ts). Last, so a new commit only changes this layer; "dev" when built without it.
ARG INRENT_RELEASE=dev
ENV INRENT_RELEASE=$INRENT_RELEASE
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.GATEWAY_PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]

# ── Worker ───────────────────────────────────────────────────────────────────
FROM source AS build-worker
RUN pnpm --filter @inrent/worker build \
 && pnpm --filter @inrent/worker deploy --legacy --prod /out \
 && cp -r packages/db/prisma /out/prisma \
 && cd /out && /repo/packages/db/node_modules/.bin/prisma generate --schema prisma/schema.prisma

FROM runtime AS worker
ENV NODE_ENV=production INRENT_ENV=production
WORKDIR /app
COPY --from=build-worker --chown=node:node /out /app
USER node
ARG INRENT_RELEASE=dev
ENV INRENT_RELEASE=$INRENT_RELEASE
CMD ["node", "--enable-source-maps", "dist/index.js"]

# ── Console gateway (Cloud VPS browser console) ──────────────────────────────
FROM source AS build-console
RUN pnpm --filter @inrent/console build  && pnpm --filter @inrent/console deploy --legacy --prod /out  && cp -r packages/db/prisma /out/prisma  && cd /out && /repo/packages/db/node_modules/.bin/prisma generate --schema prisma/schema.prisma

FROM runtime AS console
ENV NODE_ENV=production INRENT_ENV=production CONSOLE_PORT=8380 CONSOLE_HOST=0.0.0.0
WORKDIR /app
COPY --from=build-console --chown=node:node /out /app
USER node
EXPOSE 8380
ARG INRENT_RELEASE=dev
ENV INRENT_RELEASE=$INRENT_RELEASE
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.CONSOLE_PORT||8380)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]

# ── Web (Next.js standalone) ─────────────────────────────────────────────────
FROM source AS build-web
# Public values are inlined into the client bundle at build time.
ARG NEXT_PUBLIC_APP_URL=http://localhost:3000
ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:8080/v1
ARG NEXT_PUBLIC_ROOT_DOMAIN=
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL \
    NEXT_PUBLIC_ROOT_DOMAIN=$NEXT_PUBLIC_ROOT_DOMAIN \
    NODE_ENV=production
RUN pnpm --filter @inrent/web build

FROM runtime AS web
ENV NODE_ENV=production INRENT_ENV=production PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build-web --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build-web --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build-web --chown=node:node /repo/apps/web/public ./apps/web/public
USER node
EXPOSE 3000
ARG INRENT_RELEASE=dev
ENV INRENT_RELEASE=$INRENT_RELEASE
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/web/server.js"]

# ── Migrations / seed (one-off job) ──────────────────────────────────────────
FROM source AS migrate
ENV NODE_ENV=production
USER node
CMD ["pnpm", "--filter", "@inrent/db", "migrate:deploy"]
