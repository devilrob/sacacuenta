# Purchase rates: origin and retention

What SacaCuenta keeps with the rate of each purchase, how it knows where the rate came from, and what that means for elTOQUE's data.

## What is stored

Each version of a purchase (`product_acquisition_versions`) keeps its own rate, and a correction or another purchase adds a version without touching the earlier ones.

| `rate_snapshot_source` | Told as | When |
|---|---|---|
| `eltoque` | Fuente: elTOQUE | the server verified that it had offered that elTOQUE rate |
| `manual` | Tasa manual | the same, for a rate the administrator set |
| `mock`, or any source with `rate_snapshot_is_mock = 1` | Datos de prueba | the same, for test data or a simulated elTOQUE |
| `personal` | Tasa personal | the visitor wrote the rate |
| `user` | Tasa registrada en la compra | nobody knows: every purchase saved before migration 0016, and any claim the server could not verify |

`rate_snapshot_observed_at` (migration 0016) is the date its source gives a verified rate. It is empty in every other case.

## How an origin is verified

The pages where a purchase can start give every usable rate with a signed reference: currency, value, source, test-data mark and date, signed with a key derived from `COOKIE_SECRET`. The purchase comes back with that reference and the server accepts the origin only if the signature is its own, it is at most 24 hours old, the currency and the exact value are the ones of the purchase, and the rate is not later than the purchase date in Havana. Otherwise the purchase is saved with an unknown origin. A figure that matches a rate of the site proves nothing and is never compared.

A correction that keeps the rate names the version that recorded it, and the server copies the origin only if that version belongs to the same product and visitor and has the same currency, value and date.

Changing `COOKIE_SECRET` makes the references of open forms unknown. It does not change any stored purchase.

## elTOQUE retention: open question

**Whether elTOQUE's terms allow keeping its rates, and for how long, has not been confirmed. Nothing here assumes that they do.** Milestone 3 does not store more elTOQUE values than before: a purchase already kept its rate. It does add that the value is elTOQUE's and its date, which makes each one an identifiable elTOQUE figure kept without a time limit:

- in each purchase whose rate came from the site, also after the visitor deletes the product, because deleting only hides it;
- in server backups;
- in the CSV and JSON files that visitors download, which SacaCuenta cannot recall.

Ask elTOQUE before production, together with the question already open about `rate_snapshots`. If the answer sets a limit, it needs a new migration, because these rows are append-only by design. The smallest one clears the source and the date of the affected rows, leaving the visitor's own cost with the neutral label. Clearing the values as well removes the historical cost of those purchases.

## Upgrade and rollback

Migration 0016 adds one empty column. It rewrites no row and guesses no origin. It is needed because the table had a place for the source and the test-data mark, but none for the date of the rate.

There is no migration back. An older version refuses to start on the new database (`UNKNOWN_APPLIED`), so going back means restoring the backup made before the upgrade, as in [UPGRADES.md](UPGRADES.md). Purchases saved after that backup are lost.
