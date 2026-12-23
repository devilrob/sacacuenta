# Author: Roberto Martin — www.getconnection.us
#
# SacaCuenta application image (ARC-DOCKER-1..6, 8). ONE image, multi-stage, standalone Next.js server.
#
# Base: the exact-version tag node:24.21.0-bookworm-slim (Node 24.21.0 + npm 11.19.0) PINNED BY
# DIGEST: every FROM below is `<tag>@sha256:<index digest>`. The tag is only the human-readable source; Docker resolves the digest,
# so a moved tag cannot change the build. Updating the digest is a deliberate change of this file, see docs/operations/IMAGE.md.
# Releases and immutable tags are made by scripts/release-build.sh; verification is scripts/verify-image.sh.
#
# Build (metadata args are non-secret, ARC-CFG-5; omitted or empty means `unknown`, ARC-CFG-6):
#   docker build -t sacacuenta:p01-t04 --build-arg APP_VERSION=0.0.0-dev \
#     --build-arg BUILD_SHA=<7-40 lowercase hex> --build-arg BUILD_TIME=<UTC date-time ending Z> .
# Run:
#   docker run --rm -p 3000:3000 -v sacacuenta-data:/data sacacuenta:p01-t04
#
# No secret may ever be a build arg, ENV or COPY source here (ARC-DOCKER-6); secrets are injected at runtime.

# ---- deps: install the locked dependency tree (dev dependencies are needed to build only) ----------------
FROM node:24.21.0-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- build: produce the standalone server output ---------------------------------------------------------
FROM node:24.21.0-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json next.config.ts ./
COPY src ./src
RUN npm run build

# ---- runtime: only the standalone output, the config gate it runs first, and the entrypoint ---------------
FROM node:24.21.0-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS runtime

# Non-secret build metadata (ARC-CFG-5). They become plain runtime environment variables that the existing
# configuration gate validates at every container start; an empty value is treated as unset (E≡U).
ARG APP_VERSION=
ARG BUILD_SHA=
ARG BUILD_TIME=
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    APP_VERSION=${APP_VERSION} \
    BUILD_SHA=${BUILD_SHA} \
    BUILD_TIME=${BUILD_TIME}

# Fixed numeric non-root identity (ARC-DOCKER-5). /data is the only location the process may write
# (DATA_DIR defaults to /data when NODE_ENV=production, ARC-CFG registry); everything else stays root-owned.
RUN groupadd --gid 10001 sacacuenta \
 && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin sacacuenta \
 && mkdir /data \
 && chown 10001:10001 /data

# Minimal runtime: the application needs the `node` binary and the POSIX shell (`/bin/sh`, dash) that the entrypoint
# uses (`#!/bin/sh`). The package managers and the toolchain that ship with the base image (npm, npx, corepack, yarn), the Node C++ headers
# and Bash (`bash`, its `rbash` link and the `bashbug` script) are removed from the runtime filesystem; nothing is installed.
RUN rm -rf /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
           /usr/local/lib/node_modules /opt/yarn-v* /usr/local/include/node \
           /usr/bin/bash /usr/bin/rbash /usr/bin/bashbug

WORKDIR /app
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
# The authoritative pre-Next configuration gate (same source as `npm start`; not a second parser).
COPY src/server/config ./src/server/config
# The forward-only migration files the startup gate applies; root-owned and read-only like the rest of /app.
COPY migrations ./migrations
COPY --chmod=0555 scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh

# Application licence, third-party notices and licence texts (the same files as in the repository). Read-only, never used at runtime.
COPY LICENSE THIRD_PARTY_NOTICES.md /licenses/
COPY licenses /licenses/third-party

VOLUME ["/data"]
USER 10001:10001

# Documentation only: EXPOSE does not configure the listening port. PORT (default 3000) does.
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||'3000')+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# The official startup path: the entrypoint validates the ORIGINAL environment, then execs the CMD (the standalone
# server). Overriding the CMD never skips validation; only an explicit --entrypoint override would.
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
CMD ["node", "server.js"]
