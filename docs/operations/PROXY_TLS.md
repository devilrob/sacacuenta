<!-- Author: Roberto Martin — www.getconnection.us -->
# Reverse proxy, TLS and the ARC-SEC-9 headers

Contracts: ARC-SEC-6, ARC-SEC-8, ARC-SEC-9, ARC-SEC-11, ARC-DOCKER-8. This document states what the application guarantees,
what the deployment must provide, and what has and has not been validated.

## 1. Supported production topology

```
client --HTTPS--> nginx (TLS terminates here) --internal HTTP--> SacaCuenta container (port 3000)
```

- nginx is the production reference reverse proxy. The application never terminates TLS and never manages certificates.
- `TRUST_PROXY=true` **only** behind this nginx. Direct, local or development runs use `TRUST_PROXY=false`.
- Out of scope for the repository: provisioning nginx or certificates, DNS, host infrastructure, deployment.

## 2. `TRUST_PROXY` semantics (ARC-SEC-11)

| | `TRUST_PROXY=false` (default) | `TRUST_PROXY=true` (behind the trusted nginx) |
|---|---|---|
| Request is "secure" (session cookie `__Host-sc_session` + `Secure`, admin cookie `__Host-sc_admin` + `Secure`) | never; every forwarded value is ignored, an injected `X-Forwarded-Proto: https` changes nothing | only when the **first** `X-Forwarded-Proto` value is exactly `https` (trimmed, case-folded) |
| CSRF effective origin (ARC-SEC-8) | `http://<Host header>` | `https://<first X-Forwarded-Host value>` when secure, else `http://…` |
| Client identity for admin-login limits | none (global-only limits) | the **last** `X-Forwarded-For` value, only if it is a valid IP |
| Later, repeated, conflicting, substring or malformed values (`http,https`, two header lines, `nothttps`, `https;`, `,https`) | ignored | never elevate trust |

How it is enforced (measured in the pinned production build, Node 24.21.0 / Next.js 16.3.5): Next.js builds `request.url` from the client's
`X-Forwarded-Proto` with a substring test (`includes('https')`), so in development versions `X-Forwarded-Proto: https` turned an HTTP request into a "secure"
one even with `TRUST_PROXY=false`. `src/proxy.ts` now REPLACES that header on the request it forwards: `https` only for `TRUST_PROXY=true` and a
trusted first value, `http` in every other case; `src/server/identity/http.ts` applies the same first-value rule. Cookie names and attributes are
unchanged (`HttpOnly; SameSite=Lax; Path=/; Max-Age=15552000`, no `Domain`, no `Expires`, `Secure` only when secure).

### What the application cannot prove

With `TRUST_PROXY=true` the application trusts the headers it receives; it cannot tell nginx from a client that reaches port 3000 directly. The
deployment must therefore guarantee **all** of:

1. exactly **one** proxy hop (nginx);
2. the application port is **unreachable by clients** except through nginx (internal Docker network, a firewall, or a loopback-only publish);
3. nginx **overwrites** `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-For` with values it derived itself (never appends, never passes a
   client value through) and drops `X-Real-IP` and `Forwarded`;
4. TLS terminates at nginx and nginx redirects plain HTTP to the public HTTPS origin.

`docs/operations/nginx/sacacuenta.conf` implements 3 and 4 and was validated (section 6). Items 1 and 2 are properties of your network.

> **Warning — the repository `compose.yaml` publishes `"3000:3000"` on every host interface.** That is correct for a direct run
> (`TRUST_PROXY=false`) and **wrong behind nginx with `TRUST_PROXY=true`**: any client could then send `X-Forwarded-Proto: https` straight to
> the application. `compose.yaml` is only an example; keep the port unreachable with an operator-owned override, for example (illustrative,
> not part of the repository):
>
> ```yaml
> # compose.proxy.yaml — docker compose -f compose.yaml -f compose.proxy.yaml up
> services:
>   app:
>     ports: !override
>       - "127.0.0.1:3000:3000"   # nginx on the host; or `ports: !reset []` and put nginx on the same Docker network
> ```

## 3. Forwarded headers

| Header | nginx sets (`sacacuenta.conf`) | Application uses it when |
|---|---|---|
| `X-Forwarded-Proto` | `$scheme` (overwrite) | `TRUST_PROXY=true` (first value) |
| `X-Forwarded-Host` | `$http_host` (overwrite) | `TRUST_PROXY=true` (first value), for the CSRF origin |
| `X-Forwarded-For` | `$remote_addr` (overwrite) | `TRUST_PROXY=true` (last value), admin-login limits only |
| `X-Real-IP`, `Forwarded` | dropped | never |

## 4. Who owns which response header (ARC-SEC-9)

The application has **one** header mechanism, `src/proxy.ts`: `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`,
`Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `X-Frame-Options` and the nonce-based `Content-Security-Policy` (fresh 128-bit nonce
per response, propagated on the request so Next stamps its scripts; no `unsafe-inline`/`unsafe-eval` in `script-src`) on every HTML and API
response that reaches it: pages, APIs, 404/405 and the trailing-slash 308. `next.config.ts` has no `headers()` or `redirects()` entry.

- **Exclusions** (static, non-HTML, non-API): `_next/static/**` and `_next/image`, matched on whole segments only. Anything else, including
  `/_next/staticx` and `/favicon.ico` (the application ships no icon, so it is an HTML 404 and must carry the headers), gets the headers. There is
  no prefetch exclusion. The 404 page is rendered per request (`src/app/not-found.tsx`) so that it carries the nonce too.
- **HSTS** (`Strict-Transport-Security: max-age=31536000`) is emitted by nginx only, on HTTPS responses, never by the application.
- The pages that carry a nonce are rendered per request (`force-dynamic`): no static optimization or ISR for them, no CDN or shared caching of
  their HTML, and request-time server work.

## 5. Responses generated before `src/proxy.ts`

Some responses are produced by Next.js or Node before the proxy function can run, so the application cannot add headers to them. Measured in the
pinned production build: Next's repeated-slash / backslash path normalization 308 is unconditional (`resolve-routes.js`); `skipProxyUrlNormalize`
does not change it and a `headers()` rule is not applied to it. Each class has exactly one owner:

| Class | Example | Direct run (no nginx) | Through the nginx ingress |
|---|---|---|---|
| **N** normalization 308 | `//products`, `/\products`, `/a//b?x=1` | Next's 308, **no ARC-SEC-9 headers** (pinned residual) | nginx answers the same 308 (relative `Location`, query and percent-escapes kept byte for byte) **with** the full set |
| **A** absolute-form target | `GET http://host//x` | Next's 308 to an absolute URL, no headers (a browser never sends this) | nginx reduces it to its path; no redirect to the client's host |
| **M** method Next cannot build a request for | `TRACE /`, `OPTIONS *` | bare `500`, no headers | nginx: `405`/`501`/`400` **with** the set |
| **P** Node HTTP-parser rejection | missing `Host`, bad/duplicate `Content-Length`, 20 KB header | Node's `400`/`431`, no headers | nginx rejects first with its own `400`/`414`/`413` **with** the set |
| undecodable escape | `/products/%E0%A4%A` | **covered by the application**: `400` with the set (was a bare `500`) | same |
| excluded static | `/_next/static/x.js`, `/_next/image` | not HTML/API; no headers by design | same |

A direct run therefore leaves **classes N, A, M and P** without the headers. That is the enumerated, test-pinned residual
(`tests/ops/preproxy-responses.test.ts`, section 2); production uses the ingress. nginx-generated errors (400/413/414 and a gateway 502/503/504 when the application is down), the `501` method guard
and the port-80 redirect also carry the set; the nonce of an nginx-generated response is the 128-bit `$request_id` (those bodies hold no script).

## 6. The nginx configuration and how it was validated

`docs/operations/nginx/sacacuenta.conf` is a `conf.d` drop-in. Edit `server_name`, the two certificate paths and the upstream address, remove the
image's `default.conf`, and install it as `/etc/nginx/conf.d/sacacuenta.conf`. Notes that matter:

- Its `add_header` list sits at server level; `location /` defines its own `add_header`, which stops nginx adding a second copy to the
  application's responses (the application's own set is passed through untouched).
- The canonical-path step uses **named** captures (nginx percent-escapes numbered ones) and `absolute_redirect off` (so the client `Host` is never
  reflected into a `Location`). Up to 8 dirty runs are collapsed per response; a longer path takes one more 308.
- `nginx -t` fails if the upstream host does not resolve (by design).
- With nginx in a container on the same Docker network, run `nginx -s reload` after replacing the application's container: nginx keeps the address it found at start and answers 502 if it changed. With nginx on the host and `127.0.0.1:3000` this does not happen.

Validated (reference image `nginx@sha256:552e7481ca93ffccd046aa658dbbed22caefbc09c66fa7cd247cbb90b8a5c609`, nginx 1.28.0): syntax check, and live
requests from a client on an edge network through TLS to nginx to the real production application on an `--internal` network that publishes no port.
Run it yourself (needs Docker; `TMPDIR` and the repository must be visible to the daemon at the same absolute paths):

```bash
SACACUENTA_NGINX_IMAGE=nginx@sha256:552e7481ca93ffccd046aa658dbbed22caefbc09c66fa7cd247cbb90b8a5c609 \
  npx vitest run tests/ops/proxy-trust.test.ts tests/ops/preproxy-responses.test.ts
```

Without `SACACUENTA_NGINX_IMAGE` those tests are skipped (and reported as skipped); the direct-run layers always run.

**Not validated / not claimed:** any other reverse proxy; certificate issuance or renewal; HTTP/2; behavior of an nginx build other than the pinned
one; a Docker network other than the one the tests create.

## 7. Caddy (example only)

Caddy may be used as an example reverse proxy. The snippet below is **illustrative, not validated in this repository, and it does not own
class N, A, M or P**; do not use it as the production reference.

```caddyfile
sacacuenta.example.com {
    reverse_proxy app:3000
}
```

If you use it, verify yourself that it overwrites `X-Forwarded-*` from clients, keeps the application port unreachable, and answers the section 5
classes with the ARC-SEC-9 headers; until then keep `TRUST_PROXY=false`.

## 8. The request id `X-Request-Id` (ARC-API-5)

Contract: every HTTP response carries exactly **one** `X-Request-Id` of the form `req_` + 32 lowercase hex characters, and the same id is in
`error.requestId` of an error envelope and in every request-scoped log record of that request (`docs/operations/MONITORING.md`). The id is a
correlation label only; it is never an input to authentication, authorization, CSRF, session, cookie, rate-limit or trusted-scheme decisions.

**Conformance boundary (operator decision).** The requirement is met inside the supported topology of section 1 (HTTPS, trusted nginx,
`TRUST_PROXY=true`, exactly one hop, application port unreachable by clients). A direct-origin run is useful for development and controlled testing and
is **not** a conformant public deployment: its pinned residual is exactly classes N, A, M and P of section 5 and the static resources excluded from the
proxy matcher. The default `compose.yaml` publication (`3000:3000`) is neither conformant nor safe with `TRUST_PROXY=true` (section 2). A connection closed
before any HTTP response exists produces no response and is not a response lacking the header.

**Where the id comes from.** `sacacuenta.conf` mints `req_` + nginx `$request_id`, **overwrites** any client `X-Request-Id` on the request to the
application (`proxy_set_header`, never appended or passed through) and sets the id on every response nginx generates itself. `src/proxy.ts` adopts the
inbound id **only** if `TRUST_PROXY` is exactly `true` and the header has exactly one value matching `^req_[0-9a-f]{32}$` (upper-case, short, long,
repeated or comma-joined values do not); in every other case it mints its own from a CSPRNG and ignores the inbound value, so a client that reaches the
port directly can never choose its authoritative id. A well-formed header alone does not establish trust: provenance is `TRUST_PROXY=true` together with
the isolated topology, a deployment property. A directly reachable port with `TRUST_PROXY=true` can only have its logs mislabelled by a forged id; it is
already outside the supported topology (section 2). The proxy then replaces the id on the request it forwards, so the route wrapper, the response header
and the log records of one request carry one value.

| Response class | Owner of the final header | Duplicate prevention |
|---|---|---|
| API route-handler responses | the handler (same id as the context); nginx passes it through | the proxy sets the header with replace semantics; nginx adds its own only when the upstream sent none |
| `/health`, `/ready`, `/version` | `src/proxy.ts` (handlers unchanged; status, body, content type and `no-store` identical) | replace semantics |
| Proxy-generated 308 (trailing slash) and 400 (undecodable path) | `src/proxy.ts` | replace semantics |
| Next-rendered HTML and dynamic 404 | `src/proxy.ts` | replace semantics |
| Static resources excluded from the matcher (`_next/static`, `_next/image`) | nginx, filled only when the upstream response has none | empty-value `map` over `$upstream_http_x_request_id` |
| Classes N, A, M, P; nginx 400/413/414/431; the port-80 308; gateway 502/503/504 | nginx (server-level `add_header`, `always`) | single server-level directive; for nginx-generated responses the id is `req_` + the `$request_id` that is also the CSP nonce |

**Validated** (reference image `nginx@sha256:552e7481ca93ffccd046aa658dbbed22caefbc09c66fa7cd247cbb90b8a5c609`, nginx 1.28.0; `tests/ops/logging.test.ts`):
`nginx -t`, and live requests through the real nginx to the real production application for every row above (exactly one valid value per response,
distinct per request, equal to the id in the application's own log where the application logs the response), forged ids overwritten, and the echo-upstream
proof that the upstream receives one nginx-minted id. Run it yourself under the same conditions as section 6:

```bash
SACACUENTA_NGINX_IMAGE=nginx@sha256:552e7481ca93ffccd046aa658dbbed22caefbc09c66fa7cd247cbb90b8a5c609 npx vitest run tests/ops/logging.test.ts
```

**Access-log correlation (not validated).** nginx's default `combined` access-log format does not contain the id. An operator can add `$request_id` to
a custom `log_format` to join nginx access lines with application records (`req_` + `$request_id` is the id). This was **not** tested here and is not
claimed to work in your deployment.
