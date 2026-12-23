# Releasing SacaCuenta (versioned, immutable image tags)

Contract: ARC-DOCKER-7. A release is a SemVer version, a local image `sacacuenta:<VERSION>` built from a clean `main`
checkout, and a maintainer-created git tag `v<VERSION>`. `:latest` is never the deployed reference: not in `compose.yaml`, not in a
runbook, not in a command. A released version is never re-tagged or rebuilt ("never re-tag a released version"); a fix is a new version.

This procedure builds and verifies an image locally. It does NOT push to a registry, deploy, or create the git tag. Hardening of the
image is described in IMAGE.md and is not part of it.

## Prerequisites

- `git`, `docker` (daemon reachable), `bash`, network access for the base image and `npm ci` during the build.
- A checkout of the repository on branch `main` whose working tree is completely clean: no staged, unstaged or untracked file
  (`git status --porcelain --untracked-files=all` prints nothing). The script refuses anything else; it does not clean for you.
- No secret is needed or read. Do not export tokens or credentials for the build.

## Version file

`VERSION` holds one line: `MAJOR.MINOR.PATCH` (for example `1.2.3`), with no `v` prefix, no spaces and no pre-release part. The
git tag derived from it is `v<VERSION>` (`v1.2.3`). `release-build.sh` validates the file strictly and never edits it. The baseline
was `0.0.0`, the version `package.json` already declared; the maintainer chose `1.0.0` for the first release, and every
later version is chosen by the maintainer.

## Procedure

1. Start from `main`, up to date and clean. Decide the new version and edit `VERSION` (single line).
2. Add the matching section to `CHANGELOG.md` (what changed in this version only).
3. Commit both on `main` (normal task flow). The tree must be clean again afterwards.
4. Check the guards without building: `bash scripts/release-build.sh --check`.
5. Build: `bash scripts/release-build.sh` (optionally `--registry <path>` to add the local tag `<path>/sacacuenta:<VERSION>`; nothing
   is pushed). The script builds exactly `sacacuenta:<VERSION>` with:
   - build args `APP_VERSION` (= `VERSION`), `BUILD_SHA` (= the full `git rev-parse HEAD`) and `BUILD_TIME` (UTC ISO-8601
     `YYYY-MM-DDTHH:MM:SSZ`, computed once and used for both the build arg and the label);
   - OCI labels `org.opencontainers.image.version`, `.revision`, `.created` (= `BUILD_TIME`) and `.source` (`RELEASE_SOURCE` if set,
     else the `origin` URL with credentials removed, else `unknown`).
6. Inspect the labels and compare the values:
   `docker image inspect --format '{{json .Config.Labels}}' sacacuenta:<VERSION>`
7. Verify `/version` from the running image (use fake, non-secret values only; the container is local and temporary):
   `docker run -d --name sc-verify -e COOKIE_SECRET=<32+ byte test value> -e RATE_PROVIDER=manual sacacuenta:<VERSION>`, then
   `docker exec sc-verify node -e "fetch('http://127.0.0.1:3000/version').then(r=>r.text()).then(console.log)"`; the JSON `version`
   must equal `VERSION` and `commit` must equal the full commit SHA of the release commit. Remove the container afterwards.
8. Run the stack by version only (no default exists; compose fails if the variable is unset or empty):
   `SACACUENTA_VERSION=<VERSION> docker compose config` to inspect, then `SACACUENTA_VERSION=<VERSION> docker compose up` with the
   other required variables (`COOKIE_SECRET`, `RATE_PROVIDER`) exported as documented in `compose.yaml`. Do not use `--build` for a
   release.

## Release step: the git tag

Creating the tag is a maintainer decision, separate from the build, and is never done by `release-build.sh`:

```
git tag -a v<VERSION> -m "SacaCuenta <VERSION>" <release commit>
```

Publishing the tag (and any image) to a remote or registry is also an explicit maintainer step. Once `v<VERSION>` exists the
script refuses to build that version again. Never move or delete a published tag.

## Prohibited

- `:latest` (or an unset/empty version that falls back to it) as an image reference to deploy, build or document as a command.
- Re-tagging or rebuilding an existing version, or editing `VERSION` to an already tagged value.
- Adding a secret, token or credential as a build argument, label or environment variable of the image (ARC-DOCKER-6).
