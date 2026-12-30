# SacaCuenta in Portainer

The stack is [portainer/compose.yaml](portainer/compose.yaml). It works the same with `docker compose`. It was tested with Docker Compose reading it as Portainer hands it over, not inside Portainer.

## Before the first start, on the server

```sh
mkdir -p /opt/sacacuenta /etc/sacacuenta/secrets
cp -r scripts /opt/sacacuenta/            # from the source of this release: backup.sh and restore.sh
chmod 755 /etc/sacacuenta /etc/sacacuenta/secrets
```

Files in `/etc/sacacuenta/secrets` must be readable by user 10001, which is the one of the container: `chown 10001:10001 <file>; chmod 400 <file>`.

## The stack

1. In Portainer: Stacks, Add stack, Web editor. Name it `sacacuenta`. **To upgrade, keep the name of the stack you have:** the data volume takes its name from it.
2. Paste the file.
3. Add the variables, and deploy.

| Variable | Private network, HTTP | Internet, HTTPS |
|---|---|---|
| `COOKIE_SECRET` | from `openssl rand -base64 48` | the same |
| `SACACUENTA_PUBLISH` | the private address of the server, such as `192.168.1.10:3000` | leave it out: only a proxy on this server reaches the port |
| `TRUST_PROXY` | leave it out | `true`, behind the proxy of [PROXY_TLS.md](PROXY_TLS.md) |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` | optional | optional |
| `ADMIN_ACCESS` | `private` | leave it out |
| `ADMIN_TOTP_SECRET_FILE` | optional | `/run/sacacuenta/admin-totp.key` ([ADMINISTRATION.md](ADMINISTRATION.md)) |
| `RATE_PROVIDER` | `manual` or `eltoque` | the same |
| `ELTOQUE_API_TOKEN_FILE` | with `eltoque`: `/run/sacacuenta/eltoque.key` | the same |

**The password hash contains `$`.** Write it between single quotes. Without them it arrives cut, the container does not start, and its log names `ADMIN_PASSWORD_HASH`. If your Portainer does not keep the quotes, write each `$` twice.

To get the hash:

```bash
read -rs -p 'Password: ' P; echo; printf %s "$P" | docker run --rm -i --network none --entrypoint node ghcr.io/devilrob/sacacuenta:1.1.0 -e '
const c = require("node:crypto"), s = c.randomBytes(16), b = (x) => x.toString("base64").replace(/=+$/, "");
const p = require("node:fs").readFileSync(0, "utf8").normalize("NFC");
console.log("$scrypt$ln=17,r=8,p=1$" + b(s) + "$" + b(c.scryptSync(p, s, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 })));'; unset P
```

Never let a private installation be reached from the Internet: over HTTP, whoever is in the network can read the traffic.

## Backups

Once, after the first start, give the backup volume to the user of the container:

```sh
docker run --rm -u 0 --network none --entrypoint sh -v sacacuenta_sacacuenta-backups:/backups ghcr.io/devilrob/sacacuenta:1.1.0 -c 'chown 10001:10001 /backups && chmod 700 /backups'
```

Then every day, with the scheduler of the server:

```sh
docker exec "$(docker ps -q --filter label=com.docker.compose.project=sacacuenta)" sh /ops/backup.sh --backup-dir /backups
```

It must print `integrity_check: ok`. The panel shows the result in Sistema. Copy the files to another machine too.

## Upgrade, restore and rollback

Upgrade: make a backup, change the image in the stack, and deploy again. Read "From 1.0.2 to 1.1.0" in [UPGRADES.md](UPGRADES.md) first.

To restore, or to go back to the earlier version:

1. Stop the stack. Do not delete its volumes.
2. Restore with the image of the version that you will run afterwards:

   ```sh
   docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --entrypoint sh \
     -v sacacuenta_sacacuenta-data:/data -v sacacuenta_sacacuenta-backups:/backups:ro -v /opt/sacacuenta/scripts:/ops:ro \
     ghcr.io/devilrob/sacacuenta:<version> /ops/restore.sh /backups/sacacuenta-<date>.sqlite
   ```

   It must print `integrity_check: ok`. It keeps the database it replaces.
3. Deploy the stack with that image.
