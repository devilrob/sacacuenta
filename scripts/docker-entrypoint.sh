#!/bin/sh
# Author: Roberto Martin — www.getconnection.us
#
# Official container entrypoint. Every container start goes through it:
#
#   1. run the authoritative pre-Next configuration gate (src/server/config/preflight.mts, the same file
#      `npm start` runs) on the ORIGINAL environment. Invalid configuration writes one redacted line and
#      exits non-zero: this script stops (set -e) and the command is never launched;
#   2. only then exec the command, which is the standalone server (`node server.js`, the image CMD).
#      Arguments to `docker run <image> ...` replace the CMD but never skip step 1.
#
# This script contains no configuration rules: parsing, defaults and redaction live in src/server/config
# (ARC-CFG-1: one validation gate). The gate runs before anything reads or rewrites PORT, so `PORT=3000x`
# is rejected here instead of being normalised to 3000 by server.js (parseInt).
set -eu

node src/server/config/preflight.mts production

# Process mechanics, not application configuration: Docker sets HOSTNAME to the container id and
# server.js binds to it, which would make the server unreachable on the loopback interface (HEALTHCHECK)
# and from the published port. Bind all interfaces; the deployment environment controls exposure.
HOSTNAME=0.0.0.0
export HOSTNAME

# exec: the server becomes PID 1 so `docker stop` signals reach it.
exec "$@"
