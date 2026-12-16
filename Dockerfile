# Deliberately no `# syntax=docker/dockerfile:1` directive. That line makes every
# build fetch the external BuildKit frontend from Docker Hub, and an anonymous pull
# there can fail with 401/429 before a single layer is built (observed in CI on
# 2026-12-16, where it killed the verify job's image build on a docs-only commit).
# Nothing in this file needs the external frontend: multi-stage builds, COPY --from,
# --chown and HEALTHCHECK are all supported by the frontend BuildKit ships with. If a
# future stage needs a frontend-only feature (RUN --mount=type=cache, say), re-add the
# directive *and* authenticate to Docker Hub in the workflows that build this image.
#
# Multi-stage production image for the Unified POS monorepo.
# Ships the Express API *and* the built React SPA in one image (the server
# serves the SPA and the /api under a single origin). Portable: runs on any
# Docker host (Render, Railway, Fly.io, a VPS, AWS ECS, Cloud Run...).

# ─── Base ────────────────────────────────────────────────────────────────
# Node 22 LTS: the toolchain this repo now pins (vitest 5, jsdom 31) requires
# Node >= 22, and Node 20 is past end-of-life. Prisma 5.22 supports Node 22.
# Pulled from AWS ECR Public, which mirrors Docker Hub's official `library/`
# namespace without an anonymous-pull quota (GitHub-hosted runners share egress
# IPs and get throttled). Override to use the hub instead:
#   docker build --build-arg NODE_IMAGE=node:22-alpine .
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine
FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
# openssl + libc6-compat are required by Prisma's query engine on Alpine.
RUN apk add --no-cache openssl libc6-compat

# ─── Dependencies ────────────────────────────────────────────────────────
FROM base AS deps
# Copy manifests first for better layer caching.
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json ./packages/web/
# `npm ci` for fully reproducible installs from the committed package-lock.json.
# If the lockfile ever drifts from package.json this fails loudly (in CI and here)
# rather than silently resolving different versions — regenerate with `npm install`
# and commit the updated lock.
RUN npm ci

# ─── Builder ─────────────────────────────────────────────────────────────
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# 1) Generate Prisma client (needed for server TS types)
# 2) Build shared → server → web
# 3) Drop dev dependencies from the tree shipped to runtime
# 4) Regenerate the Prisma client into the pruned tree so the runtime engine is present
RUN npx prisma generate --schema=packages/server/prisma/schema.prisma \
 && npm run build:shared \
 && npm run build:server \
 && npm run build:web \
 && npm prune --omit=dev \
 && npx prisma generate --schema=packages/server/prisma/schema.prisma

# ─── Runtime ─────────────────────────────────────────────────────────────
FROM base AS runner
ENV NODE_ENV=production
# Non-root runtime user.
RUN addgroup -S nodejs -g 1001 && adduser -S posapp -u 1001 -G nodejs

COPY --from=builder --chown=posapp:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=posapp:nodejs /app/package.json ./package.json
COPY --from=builder --chown=posapp:nodejs /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=posapp:nodejs /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=posapp:nodejs /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder --chown=posapp:nodejs /app/packages/server/dist ./packages/server/dist
COPY --from=builder --chown=posapp:nodejs /app/packages/server/prisma ./packages/server/prisma
COPY --from=builder --chown=posapp:nodejs /app/packages/web/package.json ./packages/web/package.json
COPY --from=builder --chown=posapp:nodejs /app/packages/web/dist ./packages/web/dist
COPY --chown=posapp:nodejs docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENV WEB_DIST=/app/packages/web/dist \
    PORT=3001
EXPOSE 3001

# Liveness check against the /api/health probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1

USER posapp
ENTRYPOINT ["docker-entrypoint.sh"]
