# `/data` container persistence contract

## Purpose

The application image uses `/data` as its mutable-state location. The container filesystem outside `/data` is intended to work read-only (with `/tmp` supplied separately when needed). Application-level persistence is described in BACKUP_RESTORE.md and UPGRADES.md; this document covers only the container/volume contract.

## Named volumes and replacement

A Docker named volume has a lifecycle independent of a container. Removing and replacing a container does not remove the named volume, so a later compatible image that mounts the same volume at `/data` can read the data left there by the earlier container. The image runs as numeric UID/GID `10001`; Docker creates a new named volume for the image's `/data` declaration with ownership usable by that runtime user.

Run the contract check from the repository root:

```bash
bash scripts/docker-persistence-check.sh
```

The script builds a fresh, uniquely tagged local image, creates a uniquely named volume, and starts container A (`--read-only --tmpfs /tmp`, volume on `/data`). It asserts `/ready` is HTTP 200 with `"dataDir":true`, that the process runs as UID `10001`, that the root filesystem rejects writes outside `/data` and `/tmp` (ARC-DOCKER-3), and that a unique marker written into `/data` is owned by UID `10001` and readable. It then removes container A (the volume is kept), starts container B from the same image with the same volume, and proves B reads the exact marker (ARC-DOCKER-4) and returns `/ready` HTTP 200 with `"dataDir":true`. Every assertion prints a `PASS:` line; any failure prints `FAIL:` and exits non-zero.

## Bind mounts

A bind mount exposes a host path directly. The host owner is responsible for granting UID `10001` permission to write the mounted directory. A root-owned directory with mode `0555`, for example, cannot be written by the image process. The application still runs, but `/ready` returns HTTP 503 with `"dataDir":false`; operationally, that means its write/delete readiness probe cannot use `DATA_DIR` and the mount must be corrected before the service is ready.

The script independently demonstrates this case using a temporary root-owned, mode-`0555` bind directory: it asserts UID `10001` cannot write there, that the application container keeps running, and that `/ready` returns HTTP 503 with `"status":"not_ready"`, `"config":true` and `"dataDir":false`, so the failure is attributable to `/data` writability alone.

## Safety and limits

Each invocation uses a unique prefix for its image, containers, volume, marker, and bind directory. Its `EXIT` cleanup trap removes only those objects on success or failure, then verifies none remain and fails the run if any do; it never uses `docker system|container|volume|image prune` or wildcard removal of unrelated resources.

This check does not prove application-level database/business persistence, backup/restore, migration safety, or compatibility across image versions. Those concerns are covered by BACKUP_RESTORE.md and UPGRADES.md.
