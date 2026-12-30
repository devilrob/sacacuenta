# Purchases and quantities

## What each action does

| Action | Purchases | Quantity | Price |
|---|---|---|---|
| Añadir mercancía | adds one | adds what was bought | follows the new purchase |
| Actualizar cantidad | nothing | becomes the number written | nothing |
| Corregir costo original | adds a corrected version of the last one | nothing | follows the correction |

The suggested price is what replacing a unit costs today, with the profit settings of the product. It has always come from the current purchase; with more than one, that is the last one. There is no average and no choice of costing method. Each purchase keeps its own price, date and rate, so an acquisition cost can be calculated later where the rate is known. A purchase without a rate says so and nothing is estimated.

Extras (transport and others) belong to the product and count for the last purchase too. One that is "por lote" is divided by the units of that purchase, so the review lists them before saving.

## Rules

- A purchase cannot be dated before the last one, nor corrected to a date before the one that came before it: an old purchase entered late would bring back an old price.
- The purchase and the quantity are written in one transaction.
- `POST /api/products/{id}/purchases/preview` writes nothing and gives the product as it would be, and `before`: the version and quantity it was calculated on. `POST /api/products/{id}/purchases` takes that as `seen` and answers `409 VERSION_CONFLICT` if the product is no longer that. Sending the same purchase twice records it once.
- `GET /api/products/{id}/purchases` gives every version. The product page asks for it only when the visitor opens the history.

Only the last purchase can be corrected. A purchase cannot be deleted.

## Storage, upgrade and rollback

Purchases share the append-only table of the corrections, `product_acquisition_versions`. Migration 0018 adds one column, `is_new_purchase`, 0 in every existing row: until then a version was the first purchase or a correction. It rewrites no row and guesses nothing. The table demands a reason in every version after the first, so another purchase carries the fixed text `NEW_PURCHASE`, which only counts together with the mark and is never shown.

There is no migration back. Going back to an older version means restoring the server backup made before the upgrade, as in [UPGRADES.md](UPGRADES.md).
