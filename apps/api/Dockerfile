# syntax=docker/dockerfile:1
# ADR-010 §4 — Phase 1d: production-grade multi-stage API image.
#
# RUNTIME MODEL (deliberate, recorded in the ADR-010 amendment): the monorepo
# runs TypeScript natively — `dev` is `tsx watch`, `start` is
# `node --import tsx`, and @aegis/shared resolves to TS SOURCE (main:
# src/index.ts). A compiled-JS image would therefore require changing how
# EVERY consumer resolves @aegis/shared (ripple: web dev flow, turbo graph),
# which the ADR does not mandate. Instead this image ships source + tsx (a
# production dependency) behind a pruned `npm ci --omit=dev` tree: the image
# runs exactly what `npm start` runs, with the repo's typecheck as the build
# gate. Compile-to-JS is a documented future optimization, not a prerequisite
# for production-grade packaging (multi-stage, pruned deps, non-root, exec-form
# CMD so node is PID 1 and SIGTERM reaches the graceful-shutdown path).
#
# BUILD CONTEXT: REPO ROOT (workspaces layout — npm ci needs the root manifest
# + every workspace manifest to satisfy the lockfile).
#   docker build -f apps/api/Dockerfile -t aegis-api .

# ---------- Stage 1: dependency install + typecheck gate ----------
FROM node:24-slim AS build
WORKDIR /repo

# Workspace manifests first — the dependency layer caches independently of
# source changes.
COPY package.json package-lock.json turbo.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

RUN --mount=type=cache,target=/root/.npm \
    npm ci

# Full source (.dockerignore keeps out node_modules/.git/.env/docs).
COPY . .

# The repo's `build` is the monorepo typecheck — a type error fails the image.
RUN npm run build

# ---------- Stage 2: pruned runtime ----------
FROM node:24-slim AS runtime
WORKDIR /repo
ENV NODE_ENV=production

# Pruned production dependency tree. tsx is a PRODUCTION dependency (the
# runtime is TS-native by repo convention — see the header note).
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev && npm cache clean --force

# Runtime sources: the API and the workspace package it resolves at runtime
# (@aegis/shared -> packages/shared, TS source). Web is NOT in this image.
COPY packages/shared packages/shared
COPY apps/api/package.json apps/api/
COPY apps/api/src apps/api/src

# The node image ships a non-root 'node' user (uid 1000).
USER node

WORKDIR /repo/apps/api
EXPOSE 3333

# Exec form => no shell wrapper => node is PID 1 => SIGTERM reaches
# server.ts's graceful-shutdown handler directly (ADR-012 §9 drain ordering).
CMD ["node", "--import", "tsx", "src/server.ts"]