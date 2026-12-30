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

### Any size

Every copy that the site gives can come back, whatever it weighs. There is no limit of products, purchases or bytes for the whole copy; only for each request.

A request takes up to 1,000,000 bytes, before and after decompressing it, below the 1 MiB of the sample nginx configuration. A file over 900,000 bytes goes in parts, and the reader sees one file and one decision, as always:

1. The screen sends each part to `POST /api/products/import/parts` with its `position`. The first one also brings `transfer`, what the complete copy is: `parts`, `products`, `bytes` and `sha256`. The answer gives the name of the transfer, `upload`, and the other parts bring it. A part is a copy with some of the products. When one product has a history longer than a part, the next one brings the end of it in `rest` (`purchases` and `additionalCosts`).
2. The server checks each part and keeps it in the table `import_parts`, under its transfer in `import_transfers`. It takes only the next one: a repeated part, or one out of order, is refused. No product changes and no screen shows it.
3. The preview and the import are the ones above, with `upload` in place of `backup`. Both check first that every part is there and that the parts, products, bytes and digest are the announced ones. Then they join the parts and check what only shows in the whole copy (a product twice, a history out of order). The import does it again in the same transaction that writes everything and deletes the parts. If anything fails, nothing changes. The `plan` of a preview is only for the transfer that it showed.

`bytes` is the sum of the UTF-8 sizes of the text `JSON.stringify([backup, rest])` of each part. `sha256` is the digest of the digests of those texts, in hexadecimal and one after another. It finds a copy that is missing something. It is no signature: whoever sends the copy also makes the digest. The screen calculates it itself (`src/app/sha256.ts`), because browsers have the function only on HTTPS and `localhost`. So a private installation over HTTP takes back its copies like any other, with the same checks. A public one still needs HTTPS ([PROXY_TLS.md](PROXY_TLS.md)).

A transfer lasts a day from its first part, and it expires whole: all its parts are deleted together, and no later part can continue it or start it again. The server looks at this before every part, preview and import. An expired, incomplete or replaced transfer answers `UPLOAD_INTERRUPTED`, and the screen says that the upload was interrupted, that nothing changed, and to choose the copy again. A visitor has one transfer at a time and a new one takes its place. Until the next part, preview or import of anybody, an expired one is still in the database and in the backups of the server.

If the connection breaks before the answer to an import, the screen says that it does not know whether the copy came in. Opening it again tells, and repeats nothing.

The screen compresses a request over 100,000 bytes with `Content-Encoding: gzip`, only to save the visitor's data. A browser that cannot do it sends it as it is, and that fits too.

### How long it takes

Measured on the development machine, without a proxy or other visitors. The server works on one thing at a time, so the longest request is also how long everybody else waits.

| Inventory | File | Sent | Import | Every other request, at most |
|---|---|---|---|---|
| 5,000 products, one purchase each | 2.8 MB | 0.04 MB | 2.0 s | 0.1 s |
| 20,000 products, one purchase each | 11.3 MB | 0.2 MB | 9.2 s | 0.5 s |
| 1 product, 10,000 purchases and corrections | 3.5 MB | 0.06 MB | 2.0 s | 0.3 s |

The import grows with the products and purchases that it writes, about 0.2 ms for each row. The test data repeats itself, so real copies compress less. The download, the preview and the import have the whole inventory in memory. The import has to answer within the time that the proxy waits (60 seconds in nginx unless it is changed), which is far above these sizes; after that the screen says that it does not know. The largest text that Node.js can make, about 500 MB, is the end of what a download can have.

Pending for milestone 5: the same through nginx, and tests with a representative load.

## The origin of the rates

A rate of the site goes with a signature of this server (a key derived from `COOKIE_SECRET`, without expiry). When the signature does not match the currency, value, source, date and purchase date, the rate is kept with an unknown origin and the preview says how many there are. The same happens with every site rate after changing `COOKIE_SECRET` and on another installation. Personal rates stay personal. See [PURCHASE_RATES.md](PURCHASE_RATES.md) for elTOQUE's data in these files.

## Accounts

The file does not say whose it is, and an import always writes to the user of the session. An account can therefore receive the products of a visitor with the same file and the same addresses.

## Upgrade and rollback

Migration 0017 adds one empty column, `products.portable_id`, one unique index and one trigger. It rewrites no row. It is needed because a product brought back gets a new `id`: ids are unique in the whole site, and refusing one that is taken would reveal that another visitor has it. Without the identity from the file, opening the same copy twice would duplicate everything.

Migration 0019 adds the empty table `import_parts`. Migration 0020 makes it again under the new table `import_transfers`, because the parts of 0019 did not say how many they had to be. Copies that were half way are forgotten and have to be chosen again; no product is touched. They touch no other table. A request takes about a megabyte, so a larger copy has to wait somewhere until it is whole. In memory, any visitor could fill the server; in the database it takes no more than importing those products would.

There is no migration back. Going back to an older version means restoring the server backup made before the upgrade, as in [UPGRADES.md](UPGRADES.md).
