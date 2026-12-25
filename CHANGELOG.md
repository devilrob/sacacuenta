# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [SemVer](https://semver.org/).

## [1.0.1] - 2026-12-25

Security release. Everyone who uses the admin area should update and then change the admin password. See the [security advisory](https://github.com/devilrob/sacacuenta/releases/download/v1.0.1/SECURITY-ADVISORY.md) and the [upgrade instructions](https://github.com/devilrob/sacacuenta/releases/download/v1.0.1/UPGRADE.md).

### Security
- The admin login form could put the username and password in the page address when JavaScript was off or had not loaded yet. The form now sends them only in the request body and works without JavaScript.
- "Cerrar sesión" failed and left the admin session active on the server. It now ends the session on the server and clears the cookie.
- Addresses that already contain credentials are replaced by the clean login address when opened.
- The nginx reference configuration no longer logs query strings or referers.

### Changed
- After login you go to the admin area. Admin pages send signed-out visitors to login, link to each other, and have a sign-out button.

## [1.0.0]

First public release.

### Added
- Exchange rates from manual entry or from elTOQUE, with visible attribution, the last known rate as fallback, and a clear mark on old rates.
- Calculation of conversion, replacement cost, margin, suggested price and rate variation, and a quick calculator that needs no account.
- Products with their original cost kept unchanged.
- Mobile-first interface in Spanish.
- Admin area for rates, provider status, metrics and audit log. It is disabled until you configure admin credentials.
- Docker image that runs without root and with a read-only file system.
- Scripts for backup, restore, upgrade checks and rollback rehearsal.
- SacaCuenta Software License, version 1.0.
- Third-party notices and licence texts, in the repository and in the image.

### Known limitations
- SacaCuenta takes only USD from elTOQUE. MLC and the other currencies need manual rates.
- If elTOQUE sends an empty or non-numeric value for any currency, SacaCuenta rejects the whole response. It then uses the last known or manual rates.
- Advertising stays disabled.
- The image is for Linux on amd64 only.
