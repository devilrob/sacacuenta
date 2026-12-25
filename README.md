# SacaCuenta

SacaCuenta is a mobile-first web app for people who buy and sell goods connected to the Cuban market. It records what an item originally cost (USD, EUR, MLC, CAD, MXN, ZELLE, CLA and more) and keeps that cost unchanged. As exchange rates change, it shows today's replacement cost and a suggested selling price in CUP. The interface is in Spanish.

Current version: 1.0.1, for Linux on amd64.

> **Security update:** 1.0.1 fixes two problems in the admin area of 1.0.0. The admin password could appear in the page address, and signing out did not end the session. If you use the admin area, do not sign in to 1.0.0: read the [security advisory](https://github.com/devilrob/sacacuenta/releases/download/v1.0.1/SECURITY-ADVISORY.md) and follow the [upgrade instructions](https://github.com/devilrob/sacacuenta/releases/download/v1.0.1/UPGRADE.md).

## Install

You need Docker with Compose, and a reverse proxy with HTTPS for public use.

```bash
docker pull ghcr.io/devilrob/sacacuenta:1.0.1
docker tag ghcr.io/devilrob/sacacuenta:1.0.1 sacacuenta:1.0.1
```

Then follow [the runbook](docs/operations/RUNBOOK.md) for configuration, first deployment, upgrades and rollback. The settings you must provide:

| Setting | Purpose |
|---|---|
| `COOKIE_SECRET` | random secret of at least 32 bytes |
| `RATE_PROVIDER` | `manual`, or `eltoque` |
| `ELTOQUE_API_TOKEN` | only with `eltoque`: your own token from elTOQUE |

All data is in one Docker volume, mounted at `/data`. See [backup and restore](docs/operations/BACKUP_RESTORE.md).

## Limits

- SacaCuenta takes only the USD rate from elTOQUE. The other currencies need manual rates.
- Rates are for reference only.
- Advertising is off in this release.

## Using elTOQUE rates

SacaCuenta includes no elTOQUE credential, no elTOQUE data and no right to use the elTOQUE service. If you set `RATE_PROVIDER=eltoque`, you must get your own authorization and API token from elTOQUE and follow its terms. Keep the token secret: pass it only at run time in `ELTOQUE_API_TOKEN`. Keep the visible attribution `Fuente: elTOQUE · Tasas referenciales` with its link. SacaCuenta is not affiliated with or endorsed by elTOQUE.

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
