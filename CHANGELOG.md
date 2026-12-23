# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [SemVer](https://semver.org/).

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
