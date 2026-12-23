# Production image hardening

Author: Roberto Martin — www.getconnection.us

Contract: ARC-DOCKER-3/5/6 (gate G-DOCKER). The production image is reproducible, minimal, non-root and secret-free.
Releases and immutable tags are in `RELEASING.md`; this file covers what is inside the image and how to verify it.

## What the image is

- One multi-stage `Dockerfile` (`deps` → `build` → `runtime`). Dev dependencies exist only in `deps`/`build`; the runtime stage
  copies the Next.js standalone output, the static assets, the migrations, and the entrypoint/config gate. Nothing else.
- Every `FROM` is `node:24.21.0-bookworm-slim@sha256:<index digest>`. The tag is the human-readable source; Docker resolves the
  digest, so a moved tag cannot change a build.
- Runtime user is numeric `10001:10001` (`USER 10001:10001`), never root. `EXPOSE 3000` only. A `HEALTHCHECK` probes `/health`.
- The runtime filesystem has no package manager or toolchain: `npm`, `npx`, `corepack`, `yarn`, `/usr/local/lib/node_modules`,
  `/opt/yarn-*` and the Node C++ headers are removed in the runtime stage. Nothing is installed. (Layers are immutable, so the
  base image layer still contains them; they are absent from the final filesystem.)
- The build context is an allow-list (`.dockerignore`): no `.env*`, `.git`, tests, docs, or local helper files enter the build.
- No secret is a build arg, `ENV` or `COPY` source. Only `APP_VERSION`, `BUILD_SHA`, `BUILD_TIME` (non-secret metadata) are args.
  Secrets (e.g. `COOKIE_SECRET`) are injected at runtime only.

## Running it hardened

```
docker volume create sacacuenta-data
docker run -d --name sacacuenta \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v sacacuenta-data:/data \
  -e COOKIE_SECRET -e RATE_PROVIDER=manual \
  sacacuenta:<VERSION>
```

The root filesystem is read-only; the only writable paths are the `/data` volume and the `/tmp` tmpfs.

## Verifying an image

```
bash scripts/verify-image.sh sacacuenta:<VERSION>
```

Exit 0 only when every assertion passes (1 = failure, 64 = usage, 69 = Docker unavailable). It checks: all `FROM` lines pinned by
digest; `User` is `10001:10001`; exposed ports are exactly `3000/tcp`; a `/health` HEALTHCHECK exists; no secret-looking `ENV`/`ARG`
name in the image config or `docker history --no-trunc`; a `--read-only --cap-drop ALL --security-opt no-new-privileges` run becomes
healthy and `/ready` answers 200 with `"dataDir":true`; the process is UID/GID 10001 with no capabilities and `no_new_privs`; `/app`
rejects writes while `/data` and `/tmp` accept them; the final filesystem and every saved layer hold no `.env*`, `.git`, tests, docs,
or tooling; a synthetic canary secret (generated per run, injected only at runtime) is absent from config, history, filesystem and
every layer, with a positive control proving the detector works; and the image size is reported (no threshold is defined).

It removes its temporary container, volume and files on exit, never pushes, tags, logs in, or prunes, and reads no real secret.

## Updating the base image digest

1. Pick the new exact-version tag deliberately (changing the Node version is a separate change).
2. Resolve the index digest without building: `docker buildx imagetools inspect node:<tag>` (or `docker pull node:<tag>` then
   `docker image inspect --format '{{index .RepoDigests 0}}' node:<tag>`).
3. Replace the digest in all three `FROM` lines of `Dockerfile` (they must stay identical) and the tag text if it changed.
4. Rebuild with `scripts/release-build.sh`, run `bash scripts/verify-image.sh sacacuenta:<VERSION>`, and run the test suite.
5. Record the change in `CHANGELOG.md` with the new release. Never re-tag a released version.
