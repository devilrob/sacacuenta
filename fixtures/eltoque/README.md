# elTOQUE test fixtures (fictional data)

**Every file in this directory is synthetic, fictional test data.** The dates, times and rates were invented for the tests. They
are not market data, they were not received from elTOQUE, and they must never be shown or used as real rates. No file contains a
credential, an `Authorization` value, a cookie, an account identifier or an IP address.

The body fixtures follow the documented answer of `GET /v2/tasas` (elTOQUE API 2.0.0): `fecha`, `hora`, `zona_horaria`, `ventana` and
`tasas`, a list of `{ moneda, nombre, tipo, valor, calculo }`.

| File | Kind | What the tests use it for |
|---|---|---|
| `success.synthetic.json` | response body, HTTP 200 | a complete, valid answer: currencies, payment methods and cryptocurrencies |
| `partial.synthetic.json` | response body, HTTP 200 | a valid answer with only some currencies |
| `malformed.synthetic.json` | response body, HTTP 200 | an invalid body (`tasas` is not a list) that must be rejected |
| `error-401.synthetic.json` | response descriptor | missing, wrong or expired authorization |
| `error-403.synthetic.json` | response descriptor | access refused |
| `error-429.synthetic.json` | response descriptor | rate limiting, with `Retry-After` and example `X-RateLimit-*` values |
| `error-5xx.synthetic.json` | response descriptor | server failure (503 stands for the whole class) |

A response descriptor describes a whole HTTP response (status, headers, body) for tests that need the transport behaviour. It is
not a provider body.

To use the real provider you need your own authorization and API credential from elTOQUE; see the main `README.md`.

`tests/support/eltoque-simulator.mjs` is a complete simulated API over https for browser tests and demonstrations, also with invented values.
