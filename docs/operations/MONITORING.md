<!-- Author: Roberto Martin — www.getconnection.us -->
# Logging, request correlation and monitoring

Contracts: ARC-OBS-1, ARC-OBS-2, ARC-OBS-3, ARC-API-5, ARC-SEC-12 (E-LOG-1 to E-LOG-3).
Evidence: `tests/ops/logging.test.ts` and `tests/config/secret-redaction.test.ts`. This document states what the application logs, how to
correlate a response with its log records, what to probe and alert on, and — equally important — **what is not covered**. It makes no claim of
production readiness; log shipping and APM are out of scope (nothing here ships logs anywhere).

## 1. Probes: `/health` versus `/ready` (ARC-OBS-3)

| Endpoint | Meaning | Healthy | Unhealthy |
|---|---|---|---|
| `GET /health` | The process is alive. No configuration, filesystem or database is touched. | `200 {"status":"ok"}` | no answer (process or ingress down) |
| `GET /ready` | The process can serve: configuration accepted at startup, `DATA_DIR` writable, database reachable, migrations current. | `200 {"status":"ready","checks":{"config":true,"dataDir":true,"database":true,"migrations":true}}` | `503 {"status":"not_ready","checks":{…}}`, the failing check is `false` |
| `GET /version` | Build metadata only (`name`, `version`, `commit`, `buildTime`; `unknown` when not built with it). | `200` JSON | — |

All three: `Content-Type: application/json`, `Cache-Control: no-store`, no cookie, any other method is `405` with `Allow: GET` and an empty body. Use
`/health` for liveness (restart on failure) and `/ready` for readiness (stop routing traffic, investigate). A `503` from `/ready` while `/health` is `200`
means the process is up but a dependency (usually the data volume) is not. These endpoints are exempt from the ARC-API-2 envelope but **not** from
ARC-API-5: every response, including their `405`s, carries an `X-Request-Id` (section 3). Their bodies, status codes and semantics are unchanged.

## 2. Application logs: format, levels, schema (ARC-OBS-1)

The application writes **one JSON object per line** to stdout (`info`, `debug`) and stderr (`error`, `warn`); it writes no log file (E-LOG-1). Collect
them with your container runtime (for example `docker logs`); rotation, retention and shipping belong to the deployment.

| Field | Meaning |
|---|---|
| `ts` | ISO-8601 UTC time of the record |
| `level` | `error`, `warn`, `info` or `debug` |
| `msg` | a short fixed message (never built from a request body, cookie or header) |
| `scope` | `request` for a record emitted while a request is being served, `system` otherwise (startup, migrations) |
| `requestId` | present **exactly when** `scope` is `request`: `req_` + 32 lowercase hex characters |
| allowlisted fields | only: `code`, `route`, `lockoutScope`, `method`, `path`, `status`, `durationMs`, `outcome`, `idSource`, `name`, `message`, `stack`, `cause`, `routerKind`, `routeType`, `renderSource`, `correlated` |

Any other field is dropped, never printed. `LOG_LEVEL` is `debug`, `info` (default), `warn` or `error` and enables that level and the ones above it
(`error` < `warn` < `info` < `debug`). The launcher refuses to start with an invalid value; a missing value is `info`.

**Request summary** (`msg: "request completed"`): one per response of a wrapped route, written after the response exists: `requestId`, `method`, `route`
(the matched route template such as `/api/products/[id]`, never the URL or query), `status` as actually returned, `durationMs` (monotonic clock, positive),
`outcome` (`success`, `redirect`, `client_error`, `server_error`, `exception`) and `idSource`. Level: `info` for 2xx/3xx, `warn` for 4xx, `error` for 5xx;
the operational endpoints are summarized at `debug` only.

**`idSource`** says where the request's id came from: `ingress` (nginx minted it and `src/proxy.ts` adopted it; `TRUST_PROXY=true`), `proxy`
(`src/proxy.ts` minted it: `TRUST_PROXY` is not `true`, or the inbound value was missing or malformed), `forwarded` (a well-formed id arrived without the
proxy's marker, e.g. in a test), `wrapper` (the route wrapper minted it because no valid id arrived). It is a label for log interpretation, never for trust.

Other records: the proxy logs the responses it produces itself (`request redirected: trailing slash`, `request rejected: undecodable path`);
`request handler failed` (an exception escaped a wrapped API handler: the response was the ARC-API-2 `500` envelope, the record holds the error's
`name`, `code` and stack frames; its `message` is `[OMITTED]`, section 5); `framework request error` (section 4); and the per-module failure lines that existed before (`rates request failed`, `session request
failed`, `admin audit write failed`, …), now re-emitted through the same logger with the same schema.

## 3. Request correlation: the `X-Request-Id` header

Every HTTP response carries exactly one `X-Request-Id` (`req_` + 32 hex). For an error response the same value is `error.requestId` in the body and the
`requestId` of the log records of that request. To investigate a report, take the id from the response header or body and select the records:

```bash
# illustrative; adapt to your log collector
docker logs sacacuenta 2>&1 | jq -c 'select(.requestId == "req_0123456789abcdef0123456789abcdef")'
```

Relationship with nginx (`docs/operations/nginx/sacacuenta.conf`, PROXY_TLS.md section 8): nginx mints the id (`req_` + its `$request_id`), overwrites any
client `X-Request-Id` on the request to the application, and sets the id on the responses it generates itself; the application adopts it only under
`TRUST_PROXY=true` (`idSource: ingress`) and otherwise mints its own. So behind the supported topology the id in a response, in the application records
and (if you add `$request_id` to your nginx `log_format`, **not validated here**) in the nginx access log is one value. A client-supplied `X-Request-Id`
is never the authoritative id of its request. The id is a correlation label only: it grants nothing and feeds no authentication, authorization, CSRF,
session or rate-limit decision.

## 4. Errors and stack traces (E-LOG-3)

- A stack trace appears **only** in the protected log, never in an HTTP response. A response to an unexpected failure is the sanitized envelope
  (`INTERNAL_ERROR` / `SERVICE_UNAVAILABLE`) or, for failures inside Next.js itself, Next's plain `Internal Server Error`.
- Framework request errors (a rendering error, for example a request with a malformed router-state header) are recorded by the `onRequestError` hook as
  `framework request error`, `scope: request`, with the id the proxy established, `route` as the framework's route template (never the raw URL), the
  error's validated `name` (and `code`, when it has the shape of a code constant), `message: "[OMITTED]"` and the stack **frames** only (section 5). The
  error text itself is not in the record: to diagnose, use the `name`, the frames and the `route`, then reproduce with the request id's context. If a record ever shows `correlated: false` and `scope: system`, the framework did not pass a usable id and the
  record cannot be joined to a response; nothing is invented to fill the gap.
- Next.js and Node print some errors themselves (for example `⨯ Error: …` lines): that output is **not** under the application logger, is not JSON, and
  is not redacted by it.

## 5. Sensitive data and its limits (ARC-OBS-2, E-LOG-2)

By design the logs never contain request or response bodies, whole Request or Response objects, cookies, `Authorization` headers, raw query strings or
other header values; the route summary holds only the fields in section 2. What remains is protected by the mechanisms below. They are complementary,
none is a substitute for another, and each is covered by its own tests. This section describes the behavior of the code in this version;
nothing here is a claim of production readiness.

**Class P and class F.** Every field of a record is one of two kinds.

- **Class P (public structural metadata)** is exactly these seven fields: `ts`, `level`, `scope`, `requestId`, `method`, `outcome` and `idSource`. A field is
  class P only while its value passes a closed grammar or enumeration checked by the logger at emission: `ts` is the ISO-8601 UTC form of the logger's
  clock, `level` is one of `error`, `warn`, `info`, `debug`, `scope` is `request` or `system`, `requestId` is `req_` + 32 lowercase hex characters and is the
  authoritative id of the request, `method` is one of `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, `outcome` is one of `success`, `redirect`,
  `client_error`, `server_error` (derived from the status actually returned) and `idSource` is one of `ingress`, `proxy`, `forwarded`, `wrapper`. A value
  outside its set (for example a lowercase method, or the outcome `exception` that the operational wrapper uses when a handler throws) is **class F**.
  Class P values come from the clock, code constants and the validated public structure of the request and its outcome; they are **never searched,
  rewritten or suppressed** by any protection below. Class P is not claimed to be independent of all request information: `method`, `outcome` and
  `idSource` follow the validated request and its result.
- **Class F (free-form)** is every other string, key and nested value: `msg`, `route`, `path`, error content and every nested key and value. All
  protections apply to class F. Numbers and booleans are not strings and are not replaced.

**Guarantee, and what it does not claim.** The guarantee is **no secret-derived disclosure** for the known secrets below: every occurrence, raw or
JSON-escaped, of a protected value or of a request-specific secret inside a class F string is replaced. Derived means copied or transformed from text that
contained the value. Equality between a secret and a class P value, a fixed marker, a key name or serialization syntax is coincidence and is not a
disclosure: a very short secret legitimately shares letters with `[REDACTED]`, with class P words and with ordinary text, so a search of the output for
the secret proves nothing either way; the tests compare the output with an independent reference implementation of the span replacement instead. The
guarantee covers known secrets and allowlisted fields only; it does **not** claim that an arbitrary unknown secret inside free text can be recognized.

**Protected values (protection A).** Every non-empty value of the two protected configuration secrets (`COOKIE_SECRET` and `ELTOQUE_API_TOKEN`, also when the latter comes from `ELTOQUE_API_TOKEN_FILE`, as set in
the environment) and the per-process random cookie secret that the application generates outside production when `COOKIE_SECRET` is unset, for as long as
it exists. The two environment values are read by name by one narrowly scoped primitive of the configuration boundary
(`src/server/config/secret-redaction.ts`), on every call, with no cache. The ephemeral secret is read only through a property descriptor of the process
global under its registered symbol: the read never calls the function that generates it, never enumerates the global object or the environment, never
stores the value and uses the value only of a data property holding a non-empty string; an absent property or an empty string adds nothing, and an
accessor or any other representation makes the affected string `[REDACTED]` (fail closed). There is no minimum length: a one-character protected value
replaces every occurrence of itself.

**Request-specific secrets (protection C).** For the request being served: every non-empty cookie value (raw, URL-decoded and URL-encoded) and every
non-empty `Authorization` value and credential, **whatever its length** (a one-character value included). A value that is empty or whitespace-only after
trimming is not a secret, and the public `Authorization` scheme word taken alone (a header that is only a registered scheme word such as `Bearer`) is not a
secret; a cookie whose value is the same word is a secret, and a credential after the scheme is protected whatever its length. A single header token that
is not a registered scheme word could be a bare credential and stays protected. These values are taken from that request's own headers by the route
wrapper, by the framework hook and by `src/proxy.ts` for the two records it writes itself (the trailing-slash 308 and the undecodable-path 400). The proxy
hands the request's own cookie and `Authorization` values to the same emitter only as input to the replacement; they are never a field of the record and are
never written. The one place request text reaches a proxy record is the class F `path` (the pathname without its query string): it is passed whole, not cut
beforehand, so a secret cannot be split by an earlier truncation, and each occurrence of a request-specific or configured secret in it becomes `[REDACTED]`
in the single pass below, followed by the 4,000-character bound. The proxy record keeps the request id for correlation, the class P fields stay exact,
the event is still emitted and the record holds no header value.

**Mechanism: one pass over the original text.** For each class F string the occurrences of the protected values (A) and of the request-specific secrets (C)
are located on the **original** text; spans that overlap or touch are merged; each merged span becomes exactly one `[REDACTED]` in a single construction of
the output. Overlapping, nested, chained and adjacent secrets therefore leave no fragment. An emitted marker is never scanned and the output of the
replacement is never replaced again, so text that already looks like a marker in the input is ordinary text. A short secret can turn much of the sender's own
free text into `[REDACTED]`; that cost falls on the sender's own request. For the same reason a client-controlled value that equals a class F `route` or
`path` makes that field `[REDACTED]` (a documented residual). The class P fields stay exact and the record is still emitted.

**Deterministic bounds and fail-closed outcomes.** A class F string longer than 65,536 UTF-16 code units is replaced whole by `[Truncated]` before any
scan. A request with more than 512 distinct request-specific needles (raw, decoded, encoded and JSON-escaped forms counted) has every class F string of its
records replaced by `[REDACTED]`. A string in which more than 1,024 spans are located (counted during collection, before merging) is replaced whole by
`[REDACTED]`. If the configuration primitive fails, or the ephemeral value has an unexpected representation, the affected string is `[REDACTED]`. A string
that survives is then cut at 4,000 characters with `…[truncated]` appended; the cut happens after the replacement, so it can divide a marker but never
exposes a fragment. No bound, failure or collision leaves a fragment of a secret.

**Request-id correlation and record emission.** The `requestId` of a request-scoped record is always the authoritative id of the request and equals the
`X-Request-Id` of its response; redaction never rewrites, replaces or substitutes it, whatever secrets the request or the configuration holds (including a
cookie, an `Authorization` value or a configured value equal to the id). A record is dropped only when it cannot be built or written (a thrown construction,
serialization or write error, which the logger swallows), **never because of the content or length of any value**.

**Validation of `ELTOQUE_API_TOKEN` (V1).** After the existing placeholder, size and character rules, the token is rejected at startup with the rule id
`ELTOQUE_API_TOKEN_RESERVED_MARKER` when it contains one of the marker literals the logger can emit (`[REDACTED]`, `[OMITTED]`, `[Circular]`,
`[Truncated]`, `[Unreadable]`, `…[truncated]`), and with `ELTOQUE_API_TOKEN_RESERVED_LITERAL` when its raw or JSON-escaped form is contained in a reserved
output literal (the markers, the log levels, scopes, outcomes, id sources and methods, the schema and field names, `req_`, `true`, `false`, `null` and the
JSON syntax fragments), because such a value could be mistaken for the literal inside an emitted line. For example `red` is rejected (it is contained in
`redirect`) and `REDIS` is accepted. The matching is exact and case-sensitive, the configuration issue carries the variable name and the rule id only (never
the value, its length or a fragment), and **no minimum token length exists**. `COOKIE_SECRET` receives no additional validation.

**Key redaction and error text.** A value whose **key** names a secret (cookie, set-cookie, authorization, password, token, digest, secret, …), in any case
and nesting, is replaced by `[REDACTED]`. The text of an exception (`message`), a cause that is not itself an `Error`, and every other string an error
carries can hold anything, including the cookie of the request being served, so it is never printed, redacted or not (structural omission, protection B,
which is additional and never replaces the protections above). An error record keeps only `name` (an ordinary identifier, otherwise `Error`), `code` (only a
code constant such as `ECONNRESET`), `message: "[OMITTED]"`, `stack` reduced to its strictly shaped `at function (file:line:col)` frame lines and `cause`
described the same way when it is an `Error`. Records are serialized with `JSON.stringify` plus escapes for line-ending characters, so untrusted text cannot
start a new line or forge a record.

**Where the credential values are read (credential confinement).** The logging code (`src/server/log/**`) does not read, name, enumerate, cache or hold any
configured secret: it hands text to the configuration primitive and receives offsets, and it imports that one file by its direct path from `redact.ts`
only. The provider credential is therefore still read only under the configuration and provider modules.

**Limits.** The guarantee covers the allowlisted fields and the mechanisms above and **known secrets only**. It does not recognize an arbitrary unknown
secret inside an allowlisted string field (for example a URL path, which is client-chosen). The stack frames of an application error show function names and
file paths of the server. It does not cover output the application logger does not produce: Next.js and Node print some errors themselves (section 4), and
that output is neither JSON nor redacted by this policy and is not claimed to be free of request data. A logger failure is swallowed and never changes a
response.

## 6. Coverage boundaries (no universal completion-logging claim)

| Who | What |
|---|---|
| **Application-owned** | the 19 wrapped route files (API routes and `/health`, `/ready`, `/version`): a summary per response; the responses produced by `src/proxy.ts` (trailing-slash 308, undecodable-path 400); framework request errors via `onRequestError` |
| **Deployment-owned** | responses generated before `src/proxy.ts` (path-normalization 308, absolute-form targets, unsupported methods, parser rejections), nginx's own errors and redirects, and the **completion of HTML page and 404 renders**: use the ingress and its access log |
| **Not claimed** | static assets by any application wrapper; Next.js, Node and third-party output; a failure line raised while a **page** is being rendered (for example the home page calling the rates layer) is a `system` record with no `requestId`, because no request context exists there |

## 7. Alert conditions (suggested; thresholds are starting points for your environment)

| Condition | Where to observe it | Suggested alert |
|---|---|---|
| **Rate status `EXPIRED` or `UNAVAILABLE`** | `GET /api/rates`: `data.rates[].status` (`FRESH`, `STALE`, `EXPIRED`, `UNAVAILABLE`; age thresholds `RATES_FRESH_MAX_AGE_SECONDS` / `RATES_STALE_MAX_AGE_SECONDS`) | any quotable currency `EXPIRED` or `UNAVAILABLE` for more than 15 minutes; `STALE` is a warning |
| **Readiness failing** | `GET /ready` not `200` (the body names the failing check) | two consecutive failures, about a minute apart; `/health` failing is a page-now condition |
| **Database size** | the size of `${DATA_DIR}/sacacuenta.sqlite` (and its `-wal` file) against the volume capacity (DATA_VOLUME.md); the application exposes no size metric | volume above 70 % warn, above 85 % page; a sudden growth rate |
| **Refresh failures** | the aggregate `rateRefreshFailure` (UTC day) of the admin metrics view (`/api/admin/metrics`, needs an admin session) and the provider status in the admin rates view; there is **no** dedicated log record for a provider refresh failure | `rateRefreshFailure` rising while `rateRefreshSuccess` is flat for a day; combine with the rate-status alert |
| **Error volume** | records with `level: "error"`, and `request completed` records with `outcome: "server_error"` | a sustained rate above your baseline; any `request handler failed` or `framework request error` |
| **Startup** | the `system` record `startup migrations skipped: database unavailable` | any occurrence (the server stays up and `/ready` reports `503`) |

## 8. Troubleshooting

1. **Start from the id.** Header or `error.requestId` → select the records with that `requestId` (section 3). A response with an id but no record is expected
   for the deployment-owned classes of section 6.
2. **`503` on `/ready`.** Read `checks`: `dataDir` false → the volume is missing or read-only; `database`/`migrations` false → see UPGRADES.md and
   BACKUP_RESTORE.md. The startup record above usually names the cause (`code` only, never a path).
3. **No `requestId` in an error line.** `scope: system` records belong to no request (startup, page rendering). `correlated: false` means the framework hook
   could not read an id.
4. **Two different ids for one transaction, or no header at all.** Behind nginx this should not happen; check that `sacacuenta.conf` is the file in use
   (`proxy_set_header X-Request-Id`), that `TRUST_PROXY=true` matches the topology, and that the response did not come from a direct run (section 9).
5. **Nothing is logged at `info`.** `LOG_LEVEL` may be `warn` or `error`; the operational endpoints are `debug` only.

## 9. Deployment assumptions and what is not claimed

- The request-id and logging contract is met inside the **supported topology**: client → HTTPS → trusted nginx (PROXY_TLS.md) → internal HTTP → the
  application, `TRUST_PROXY=true`, one hop, application port unreachable by clients. A direct-origin run is for development and controlled testing; its
  pinned residual (classes N, A, M, P and the static resources excluded from the proxy matcher) carries no id and is **not** a conformant public deployment.
- The default `compose.yaml` publishes `3000:3000` on every interface. That is neither conformant nor safe with `TRUST_PROXY=true` (PROXY_TLS.md section 2)
  and is **not changed** by this task.
- This document and the tests do not claim production readiness, an external log pipeline, an APM, or the behavior of any proxy other than the pinned
  nginx. Alert thresholds above are suggestions, not measured service levels.
