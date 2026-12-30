# SacaCuenta

SacaCuenta is a mobile-first web app for people who buy and sell goods connected to the Cuban market. It records what an item originally cost (USD, EUR, MLC, CAD, MXN, ZELLE, CLA and more) and keeps that cost unchanged. As exchange rates change, it shows today's replacement cost and a suggested selling price in CUP. The interface is in Spanish.

Current version: 1.1.0, for Linux on amd64.

> **Security update:** 1.0.1 fixes two problems in the admin area of 1.0.0. The admin password could appear in the page address, and signing out did not end the session. If you use the admin area, do not sign in to 1.0.0: read the [security advisory](https://github.com/devilrob/sacacuenta/releases/download/v1.0.1/SECURITY-ADVISORY.md) and follow the [upgrade instructions](https://github.com/devilrob/sacacuenta/releases/download/v1.0.2/UPGRADE.md).

## Install

You need Docker with Compose, and a reverse proxy with HTTPS for public use.

```bash
docker pull ghcr.io/devilrob/sacacuenta:1.1.0
docker tag ghcr.io/devilrob/sacacuenta:1.1.0 sacacuenta:1.1.0
```

Then follow [the runbook](docs/operations/RUNBOOK.md) for configuration, first deployment, upgrades and rollback, or [PORTAINER.md](docs/operations/PORTAINER.md) if you use Portainer. **If you have 1.0.2, read [how to upgrade](docs/operations/UPGRADES.md#from-102-to-110) first.** The settings you must provide:

| Setting | Purpose |
|---|---|
| `COOKIE_SECRET` | random secret of at least 32 bytes |
| `RATE_PROVIDER` | `manual`, or `eltoque` |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` | optional: the administrator. See [ADMINISTRATION.md](docs/operations/ADMINISTRATION.md) |
| `ADMIN_TOTP_SECRET_FILE` | the administrator's second step, required when the Internet reaches the installation |
| `ADMIN_ACCESS` | `private` if the Internet does not reach it |
| `ELTOQUE_API_TOKEN_FILE` | only with `eltoque`: absolute path, inside the container, of a protected file with your own token from elTOQUE. It can be added or replaced without a restart |
| `ELTOQUE_API_TOKEN` | the token itself, instead of the file. Set only one of the two |
| `ELTOQUE_SYNC_INTERVAL_SECONDS` | optional: time between two synchronizations, 60 to 21600 (default 600; keep it in production) |
| `ELTOQUE_SIMULATED` | only for demonstrations: `true` when `ELTOQUE_BASE_URL` is a simulated API. Every page then says that the rates are invented |

All data is in one Docker volume, mounted at `/data`. See [backup and restore](docs/operations/BACKUP_RESTORE.md).

## Limits

- One container for each database. [Measured limits](docs/operations/PERFORMANCE.md).
- SacaCuenta takes from elTOQUE the currencies and payment methods it publishes. elTOQUE no longer publishes MLC: it needs a manual rate. Cryptocurrencies are not used.
- Rates are for reference only.
- Advertising is off in this release.

## Using elTOQUE rates

SacaCuenta includes no elTOQUE credential, no elTOQUE data and no right to use the elTOQUE service. If you set `RATE_PROVIDER=eltoque`, you must get your own authorization and API token from elTOQUE and follow its terms. Keep the token secret: pass it only at run time, in a protected file (`ELTOQUE_API_TOKEN_FILE`) or in `ELTOQUE_API_TOKEN`. Keep the visible attribution `Fuente: elTOQUE · Tasas referenciales` with its link. SacaCuenta is not affiliated with or endorsed by elTOQUE.

SacaCuenta uses version 2 of the elTOQUE API. It asks for the rates in the background, by default every 10 minutes, and stores them; visitors never wait for elTOQUE. The page `/admin/eltoque` shows the state of the connection, tests it, synchronizes on demand and lists what elTOQUE publishes. A new currency is not public until the administrator activates it. See [ADMINISTRATION.md](docs/operations/ADMINISTRATION.md) for the administration panel.

To try it without a token or the real service, use the simulated API with invented values: `node tests/support/eltoque-simulator.mjs`. The file explains how. Set `ELTOQUE_SIMULATED=true` with it. A demonstration can use a shorter `ELTOQUE_SYNC_INTERVAL_SECONDS`, such as 60, to show changes sooner; the default stays 600.

The elTOQUE files in `fixtures/eltoque/` are fictional test data.

## Build and test

Node.js 24.21.0 and npm 11.19.0.

```bash
npm ci
npm run lint && npm run typecheck && npm test
bash scripts/release-build.sh --check
```

Codes such as `ARC-SEC-9`, `CFG-X4` or `E-TEST-6` in comments and test names are short labels for design rules. The rules themselves are described where the code uses them.

## Licence

SacaCuenta is proprietary, source-available software under the [SacaCuenta Software License, version 1.0](LICENSE).

- You may use it free of charge for yourself and for the internal operations of your own business or organization, host it yourself, and modify it privately for those uses.
- You may not redistribute copies, even free and unmodified, or offer SacaCuenta to others as a service, except as the licence, GitHub's terms, third-party licences or the law allow.
- For commercial distribution or other uses, ask for written permission: info@getconnection.us.

This is a summary. The LICENSE file is what applies. The third-party components keep their own licences: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Author: Roberto Martin, [www.getconnection.us](https://www.getconnection.us)
