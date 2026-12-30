# Copies of the products (JSON)

A visitor can download all their products in one file and open it later: in the same browser, on another phone, or one day in an account. It is not the CSV report, which is for a spreadsheet and cannot be brought back, and it does not replace the backups of the server.

## The file

`GET /api/products/backup` gives `sacacuenta-copia.json`:

```json
{ "format": "sacacuenta-products", "version": 2, "exportedAt": "…", "products": [ … ] }
```

Each product has a stable `id`, its name, notes, quantity, profit method and percentage, rounding, creation date, extras (the removed ones too, with their dates) and `purchases`: every purchase and, after each one, its corrections, in order, with their dates and rates. A correction has a `correctionReason`; an entry with `null` there is a purchase. Decimals are text, exactly as they were typed.

It has no user, session, cookie, key, administrator data, advertising data or rates other than the ones recorded in the purchases. Deleted products are not in it. Whoever has the file can read the products.

A change that an older reader would misunderstand needs a new `version`. Version 2 brought more than one purchase of a product. Version 1 files still open: in them only the first entry is a purchase. A server refuses a version that it does not know with `UNSUPPORTED_VERSION` and changes nothing.

## Opening it

1. `POST /api/products/import/preview` checks the whole file with the rules of typed data and says what each product is: new, the same, different from the one the visitor has, or called like another one. One wrong value refuses the file. Nothing is written.
2. `POST /api/products/import` brings the `plan` of that preview. It reads and writes in one transaction. If the file or the visitor's products are no longer the ones of the preview, the answer is `409 IMPORT_CHANGED` and nothing changes.

By default only new products are added. The visitor has to ask for the ones that repeat a name. Replacing different ones takes the choice and the exact number (`confirmReplace`). A replaced product is marked deleted and stays in the database with its history, but the visitor has no screen to recover it.

A request takes up to 1,000,000 bytes, below the 1 MiB of the sample nginx configuration. The screen splits a larger file into parts. Each part is all or nothing. If one fails, the earlier ones stay, and opening the file again does not repeat them.

## The origin of the rates

A rate of the site goes with a signature of this server (a key derived from `COOKIE_SECRET`, without expiry). When the signature does not match the currency, value, source, date and purchase date, the rate is kept with an unknown origin and the preview says how many there are. The same happens with every site rate after changing `COOKIE_SECRET` and on another installation. Personal rates stay personal. See [PURCHASE_RATES.md](PURCHASE_RATES.md) for elTOQUE's data in these files.

## Accounts

The file does not say whose it is, and an import always writes to the user of the session. An account can therefore receive the products of a visitor with the same file and the same addresses.

## Upgrade and rollback

Migration 0017 adds one empty column, `products.portable_id`, one unique index and one trigger. It rewrites no row. It is needed because a product brought back gets a new `id`: ids are unique in the whole site, and refusing one that is taken would reveal that another visitor has it. Without the identity from the file, opening the same copy twice would duplicate everything.

There is no migration back. Going back to an older version means restoring the server backup made before the upgrade, as in [UPGRADES.md](UPGRADES.md).
