# syntax=docker/dockerfile:1
# ADR-010 §4 — Phase 1d: production-grade multi-stage web image.
#
# Vite static build => nginx:alpine serving dist/ + a same-origin /api reverse
# proxy. The SPA's fetch() calls are RELATIVE paths (no VITE_API_URL exists),
# so in production the browser talks to one origin and nginx forwards /api to
# the API container — no CORS round-trip, no app-code coupling (the proxy
# target lives in infra config, which is exactly where the ADR-010 §4
# "k8s-ready seam" puts it: a Kubernetes migration swaps this nginx layer for
# an Ingress, not a code change).
#
# VITE_* config is BAKED AT BUILD TIME (Vite semantics) — per-environment
# values arrive as build args; compose interpolates them from .env.
#
# BUILD CONTEXT: REPO ROOT.
#   docker build -f apps/web/Dockerfile -t aegis-web .
#   (compose dev profile additionally builds the `dev` target for Vite HMR)

# ---------- Stage 1: dependency install + static build ----------
FROM node:26-slim AS build
WORKDIR /repo

# Build-time OIDC client config (baked into the bundle — Vite semantics).
ARG VITE_KEYCLOAK_URL=http://localhost:8080
ARG VITE_KEYCLOAK_REALM=aegis
ARG VITE_KEYCLOAK_CLIENT_ID=aegis-web
ENV VITE_KEYCLOAK_URL=${VITE_KEYCLOAK_URL} \
    VITE_KEYCLOAK_REALM=${VITE_KEYCLOAK_REALM} \
    VITE_KEYCLOAK_CLIENT_ID=${VITE_KEYCLOAK_CLIENT_ID}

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

# The repo build gates on the monorepo typecheck; filtered to web for speed.
RUN npx turbo run build --filter=@aegis/web

# ---------- Stage 1b: dev target (compose `dev` profile only) ----------
# Vite dev server with full dependency tree; compose volume-mounts the
# sources for HMR. NOT used in staging/prod.
FROM build AS dev
WORKDIR /repo/apps/web
EXPOSE 5173
CMD ["npx", "vite", "--port", "5173", "--host", "0.0.0.0"]

# ---------- Stage 2: nginx runtime ----------
FROM nginx:1.29-alpine AS runtime

# SPA + same-origin /api proxy + security headers + SSE-friendly buffering.
COPY infra/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html

EXPOSE 80
# nginx:alpine ships its own signal handling (master as root, workers as
# nginx) — no exec-form concern here; the API image carries the PID-1 note.