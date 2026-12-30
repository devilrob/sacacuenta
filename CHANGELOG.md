# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [SemVer](https://semver.org/).

## [Unreleased]

## [1.1.0] - 2026-12-30

**Before you upgrade, if you use the administration:** set `ADMIN_TOTP_SECRET_FILE` (or `ADMIN_TOTP_SECRET`), or `ADMIN_ACCESS=private` if the Internet does not reach your installation. Without either, nobody can sign in to `/admin`; the rest of the site works. See [the upgrade instructions](docs/operations/UPGRADES.md#from-102-to-110).

### Added
- elTOQUE API v2. SacaCuenta now takes from elTOQUE every currency and payment method it publishes, not only USD.
- `/admin/eltoque`: state of the connection, connection test, synchronization on demand, reported request limit, recent errors, and the currencies elTOQUE publishes. A new currency is not public until the administrator activates it.
- `ELTOQUE_API_TOKEN_FILE`: the elTOQUE token in a protected file, which can be added or replaced without a restart. `ELTOQUE_SYNC_INTERVAL_SECONDS`: how often rates are synchronized (default 10 minutes).
- Each rate shows its date in Havana time and whether elTOQUE calculated it as a median or a moving average. `GET /api/rates` has three new fields: `calculation`, `notPublished` and `freshness` (`FRESH` or `STALE` by age alone). `status` keeps its meaning.
- `ELTOQUE_SIMULATED=true` for demonstrations against a simulated API: every page says so, also before the first rate arrives, and nothing invented is attributed to elTOQUE. `GET /api/rates` adds `meta.simulated`, and `simulated` in each currency whose value or withdrawal comes from the simulation.
- The origin of each value and of each withdrawal is stored with it: real, simulated, or unknown when it was stored before this was recorded. It does not depend on the configured provider. What is unknown is attributed to nobody: `GET /api/rates` marks it with `unverified`, and such a value has `source: "unknown"`.
- A currency whose entry arrived damaged or repeated is told as that, on the site and in the administration, and never as one that elTOQUE does not publish. When no complete answer has settled whether it is published, the site says that it is not confirmed. `GET /api/rates` adds `availability` (`state` and `origin`) to those currencies and to the ones not published.
- Failures, waits, the last success and new currencies are told in the administration in the name of the source they came from, real or simulated, whatever is configured now. Those recorded before this was stored name nobody.
- New public interface. The first page is the calculator: cost, profit and the selling price at once, with the sum written out. On a phone the price stays in sight while typing.
- Currency converter, in the same page as the calculator.
- When the site has no usable rate for a currency, the calculator accepts the reader's own rate, only for that calculation. It is told as "Tasa personal", also in the copied prices. It never replaces a usable rate of the site, nor becomes one.
- "Precio en otras monedas", under the suggested price of the calculator and of each product: the same price in every currency and payment method the site offers with a usable rate, with the value, source, state and age of each rate. Currencies without a usable rate are named and get no figure. "Copiar precios" copies them as text, with old and manual rates marked.
- `GET /api/products/{id}` adds `meta.rates`: the public rates, as in `GET /api/rates`, from the same moment as the valuation.
- "Guardar como producto" takes the calculation to the form of a new product.
- `/rates`: every currency with its value, type, source and age, and the ones without a rate with what is known about them. `/privacy`: the privacy notice.
- Navigation in the header on a wide screen, and the current page marked everywhere. Dark colours follow the setting of the device.
- The result of a synchronization counts apart the entries received, the rates accepted, and the entries discarded because they were damaged or their currency came more than once.

- Administration panel with its own menu, for the owner of the installation: `/admin` (what needs attention and the last changes), rates, elTOQUE, usage, security and system. It works on a phone. See [ADMINISTRATION.md](docs/operations/ADMINISTRATION.md).
- Second step to sign in to the administration: a six-digit code of any authenticator application (`ADMIN_TOTP_SECRET` or `ADMIN_TOTP_SECRET_FILE`). A code works once.
- `/admin/security`: open sessions, closing the others, failed sign-ins and the log of changes. `/admin/system`: version, database, free space, last backup and limits.
- `scripts/backup.sh` leaves the result of each run in the data directory, and the panel tells a verified backup, a failed one and an unknown state apart. It warns after 48 hours without a verified one.
- Example of a Portainer stack, [PORTAINER.md](docs/operations/PORTAINER.md), and [measured limits](docs/operations/PERFORMANCE.md).
- Setting a manual rate replaces the one of the same currency and use in one step. Before removing one, the panel says which rate the site will use.

### Changed
- Starting the application, or changing the administrator's user, password or second step, closes every administrator session.
- The end date of a manual rate is written and read in the time of Havana, not in the time zone of the browser.
- `GET /api/admin/metrics` has only totals of usage, and none when fewer than five browsers were active in 30 days. The state of the server is in `GET /api/admin/system`.
- While advertising is off, its administration page and API answer 404. The page is no longer in the menu.
- Product list: search by name, filters (stock, without a price today, cost that rose, currency of the purchase) and the totals of every product that matches: what it costs to replace, what it would sell for and the profit, in CUP and from unrounded figures. A product without a rate is left out of the totals and named. Selling prices can be seen in another currency, with the price in CUP under them; the choice is kept only in the browser. New `GET /api/products/overview`; `GET /api/products` is unchanged.
- Export every product to a CSV report for a spreadsheet: exact figures of the engine, the origin of each purchase rate, why a price is missing, and prices in the chosen currency. Text that a spreadsheet could run as a formula is made plain text. New `GET /api/products/export`.
- "Añadir mercancía" records another purchase of a product with three answers, shows the new quantity and price before saving, and keeps the profit settings and every earlier purchase. "Actualizar cantidad" changes only how many there are. See [PURCHASES.md](docs/operations/PURCHASES.md).
- Download every product in one JSON file and open it in another browser, with the whole history of each purchase. The file is checked and previewed before anything changes; only new products are added unless the visitor asks for more, and replacing takes a second confirmation. See [PRODUCT_COPIES.md](docs/operations/PRODUCT_COPIES.md).
- The rate saved with a purchase keeps where it came from, verified by the server: elTOQUE, a manual rate of the site, the visitor's own, or test data, with the date of the rate when it is one of the site. Each correction keeps its own. A rate saved before this, or one the server could not verify, is told as "Tasa registrada en la compra". See [PURCHASE_RATES.md](docs/operations/PURCHASE_RATES.md), also about elTOQUE's data.
- `/` was the list of rates, which is now at `/rates`. `/calculator` still works and shows the same page as `/`.
- The calculator says "Recargo sobre el costo" and "Margen sobre la venta", with an example of each. It starts with 30 % and rounds to 1 CUP; extras and rounding are folded away.
- The product list and the product page show what replacing the product costs today, how much that changed since the purchase, and the profit per unit.
- Numbers are written as `1.250` and `8.312,50` on every public page.
- Rates are synchronized in the background. Visitors never wait for elTOQUE.
- elTOQUE no longer publishes MLC, so MLC needs a manual rate. When a currency is missing from a valid elTOQUE answer, its last value stops being used at once and the manual fallback applies. There are two exceptions, in which the last value stays as a last known value: the currency's own entry was malformed, or some entry was so damaged that nobody can say which currency it was.
- After a failed synchronization the stored rate is the last known one, as in 1.0.2: it is marked as a fallback and a newer manual fallback replaces it. The same holds when the synchronization was interrupted, when its result could not be stored, or when the answer did not bring a usable value for that currency. This does not depend on the server's clock.
- When elTOQUE asks to wait (HTTP 429), also in answer to a connection test, a restart respects the rest of the wait.
- After changing `RATE_PROVIDER` to `manual`, the site still says which currencies elTOQUE no longer published and how it calculated the values that remain.
- A recent manual fallback is shown as recent, with a note that it is a manual backup. It is used in the same cases as before.
- A currency the administrator hides stays hidden, also when elTOQUE changes its type or `RATE_PROVIDER` changes. A currency outside the built-in list has no rate, not even a manual one, while elTOQUE classifies it as a cryptocurrency or an unknown type.
- After a rejected token, automatic requests stop until the token changes or a connection test works.

### Fixed
- The data comparison of the runbook took every table that gained a column for a changed one.
- Changing the currency or the date of a purchase, in a new product or in "Corregir costo original", kept the previous rate and saved a wrong cost. The rate now goes with its currency and its date: when either changes, or when a calculation is saved, only a rate that its source dates on that day in Havana is filled in. An older one is offered with its origin and date, and is used only if the reader confirms it.
- A currency with digits in its code, activated by the administrator, could not be used in a calculation, and a product with it could not be read.

### Removed
- elTOQUE API v1.

The database gets five new tables and some empty columns (migrations 0011 to 0020). To go back to 1.0.2, restore a backup made before the upgrade.

## [1.0.2] - 2026-12-26

Before you upgrade, review your manual rates: old ones can start giving prices again. See the [upgrade instructions](https://github.com/devilrob/sacacuenta/releases/download/v1.0.2/UPGRADE.md).

### Fixed
- Manual rates no longer stop giving prices after 48 hours. They are valid until you revoke them or their end date arrives, and their age is always shown.
- When the automatic rate has expired or is missing, a valid manual fallback is used even if it is older. An older fallback still never replaces an automatic rate that is usable.
- A manual fallback is no longer described as "the last known value".

### Changed
- The calculator and the product page show the age of each rate, as the home page does. For this, each rate in the current valuation returned by the products API has a new field, `ageSeconds`.
- The admin form explains what happens when the end date is left empty.

No database or configuration changes. You can go back to 1.0.1 without restoring a backup.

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
