# Changelog

## Unreleased

## [2.18.1] - 2026-12-24

### Fixed

- Policy edits preserve server-managed client key attribution and enrollment data. Editors can submit the returned metadata revision to reject stale writes.

## [2.18.0] - 2026-12-23

### Added

- Use `restrictedInference` to require model and provider allowlists and
  limit calls to text and local function tools.
- Routing previews stay local. Shadow classification requires explicit
  `allowShadowDecision` consent after routing. Existing keys default to no
  classification. The explicit Decisions endpoint remains separate.

### Security

- Update Hono to 4.13.28 so HEAD requests cancel discarded streaming provider
  responses (GHSA-mw99-gmf7-9h45).

## [2.17.0] - 2026-12-22

### Changed

- The [dashboard proxy and legacy upgrade routes](README.md#legacy-admin-routes) now link
  to migration guidance and record aggregate usage on the protected metrics endpoint.
  Existing clients retain their access and response formats.

- The server bundles only product migration helpers and the legacy upgrade client. Existing
  managed installations still delegate upgrade and rollback to their pinned launcher. The local
  helpers share HiveCommon's lock, backup gate and storage marker behavior.

### Removed

- Removed the unused IAM proxy request generator and its snapshot. Existing bridge
  refusals, account containment and recovery routes keep their current behavior.

### Fixed

- Health now reports the installed Emberpath release. The migration history belongs to
  this product and preserves the released migration IDs, order and checksums. Native
  update status uses the product version and no longer reports spurious skew from
  the retired Hive launcher.
- Update the MySQL driver used by Prisma tooling.

## [2.16.3] - 2026-12-17

### Fixed

- The Anthropic and Ollama stream translators no longer hold an unfinished upstream event
  without limit. An event (or Ollama NDJSON line) larger than 1 MiB, the suite's shared SSE
  event limit, ends the stream with the error event each translator already sends for an
  upstream failure (`upstream_error`; `response.failed` for an Anthropic Responses API stream)
  and a `STREAM_FAILED` trace, and the upstream request is cancelled. Streams within the
  limit are relayed byte for byte as before.

### Changed

- Relayed streams and request bodies are copied less, and quota bookkeeping prepares its
  statements once per connection. Relayed bytes, traces and metrics are unchanged.
- The SQLite storage boundary and its patched-SQLite version check now come from the shared
  HiveCommon 0.14.0 `/sqlite` module. Same driver, version floor and error codes.

## [2.16.2] - 2026-12-16

- Refresh the Node HTTP adapter to 2.1.13. Refresh the development-only Vite lock.
- Remove the development-only Prisma CLI and schema engines from production images. The image build now checks offline database initialization and generated-client queries.

## [2.16.1] - 2026-12-14

- Reject a mismatched direct TypeSafe Jev release for an exact three-part version pin.
  Keep rolling channels available across upgrades and record recognized served versions separately in traces.

- The README and AGENTS.md name the published image, `ghcr.io/hivemagnus/emberpath`, and say that
  Hive 4 installs Emberpath on each Agent server.

## [2.16.0] - 2026-12-12

- Retire the Oathweave admin proxy, password relay and actor enrollment and rotation. Remove gateway client secrets and use browser authorization before upgrading. Disable still contains local keys and linked memory agents. Disable the identity separately in Oathweave.

## [2.15.0] - 2026-12-11

- An assigned Ops user can administer a linked Agent server within their exact router permissions
  without a local admin account. Existing account mappings retain their audit identity.

- Adds `OATHWEAVE_AUDIENCE`, the one audience accepted on Oathweave user tokens for the admin API
  (default `emberpath`, unchanged). A suite v4 Agent server sets `emberpath@<serverId>`; any
  other value (another product's audience included) stops the start.
- Adds `EMBERPATH_IAM_BRIDGE` (`legacy`, the default and today's behaviour, or `off`). With `off`
  Emberpath makes no call to Oathweave's admin API: `/api/iam/*`, actor onboarding and actor
  rotation answer `410 IAM_BRIDGE_DISABLED`; actor disable still disables the router key and the
  HiveMem agent and reports the Oathweave step as skipped; the operator token exchange, the
  password relay and the status page's Oathweave probe are off; and
  `HIVE_ROUTER_AUTH_MODE=iam-oidc` or a set `HIVE_ROUTER_IAM_CLIENT_SECRET` stops the start.
- Rebuilds the suite container images with Node.js 26.15.0.

## [2.14.1] - 2026-12-04

- Adaptive routing uses up to 5,000 eligible samples per provider. High-volume providers no longer crowd quieter ones out of the scoring window.

## [2.14.0] - 2026-12-03

- No database migration; a Hive suite upgrade does not need `--allow-migrations` for Emberpath. New settings and changed defaults are listed under Upgrade notes; each has a value that restores the earlier behaviour.

### Upgrade notes

- **Identity administration through the console needs the matching Oathweave.** The IAM proxy
  (`/api/iam/*`) and actor onboarding, rotation and disable (`/api/hive/actors`) no longer ask
  Oathweave to believe an `x-hive-operator` header (see Security). Upgrade Oathweave to a
  release after 2.9.3 first, then Emberpath, or both together as the suite does. No Emberpath
  setting is new or renamed, and Oathweave needs no setting either: its token-exchange policy
  for the `hive-router` client is built in.
  - *`HIVE_ROUTER_AUTH_MODE=iam-oidc`* (with the deprecated `EMBERPATH_PASSWORD_RELAY=true`):
    each call is made with a token Oathweave issued for the signed-in person. Operators need
    the Oathweave permission for what they do through the proxy (a `SUPER_ADMIN` has them
    all), and sign in again after Emberpath restarts before they administer identity (`403
    STEP_UP_REQUIRED` with `reason: "IAM_SESSION_REQUIRED"`; `POST /api/auth/reauthenticate`
    or a new sign-in cures it). In front of an
    Oathweave up to 2.9.3 these calls are refused (`403 IAM_OPERATOR_TOKEN_REFUSED`) until
    Oathweave is upgraded.
  - *`HIVE_ROUTER_AUTH_MODE=os`*: nothing changes in Emberpath. The matching Oathweave gives
    these calls the `hive-router` client's own permissions and no longer treats them as
    `SUPER_ADMIN`; what that excludes is listed in
    [docs/OATHWEAVE.md](docs/OATHWEAVE.md#identity-administration-through-the-console).
  - HiveXUI with Oathweave browser sign-in (the suite default) does not use these paths and
    is not affected.
- **An Oathweave session stays open per `iam-oidc` admin session.** The password sign-in used
  to end both Oathweave sessions it opened. It now keeps the one opened with the `hive-router`
  client for as long as the admin session lasts (24 hours at most), in memory, and ends it on
  sign-out and re-authentication. It shows in the person's session list in Oathweave; ending
  it there ends the operator's identity administration through Emberpath at once.

- **Keys with `allowedModels` that use routing traits.** A request with a routing trait
  (`x-hive-routing-trait`, `x-routing-trait` or `/v1/traits/<trait>/...`) is now checked
  against the trait: the trait's alias name, or the model it resolves to, must be on the
  key's list. The `model` in the body, which routing ignores when a trait is given, no
  longer counts. Add the alias name to `allowedModels` for keys that are meant to use a
  trait. Keys without `allowedModels`, and requests without a trait, are unchanged.

- **Spend budgets count answers without reported usage.** A key's `dailyCostUsd` and
  `monthlyCostUsd` used to count a request as nothing whenever the provider reported no token
  usage. Such a request is now charged an estimate (about four characters per token of the
  request body and the generated text) at the provider's declared prices, and its ledger row
  is marked estimated. Spend totals in key usage trends therefore include estimated requests
  (`estimatedRequests` says how many). A provider without declared prices still counts as
  nothing. Keys without a spend budget are not limited by this; their usage trends show the
  estimated cost as well.
- **Native Ollama generations use Ollama's own token counts.** `/api/chat` and
  `/api/generate` answers that carry `prompt_eval_count` and `eval_count` are recorded with
  those counts and no longer as estimates, so a key's token budget is settled at the reported
  tokens (it kept the full reservation before) and its spend at the declared prices.
- **Streams of keys with a spend budget.** For a key with `dailyCostUsd` or `monthlyCostUsd`,
  Emberpath adds `stream_options.include_usage` to streamed `/v1/chat/completions` and
  `/v1/completions` requests. A client that did not ask for usage does not see the extra
  usage chunk. A provider that answers `400` or `422` to the option is asked again without
  it (one more upstream request), and the answer is then charged by estimate.

- **New limits on how much provider capacity one client can hold.** Four defaults change or
  are new; each is a setting, and `0` restores the old unlimited behaviour:
  - `EMBERPATH_KEY_MAX_IN_FLIGHT` (new, default `64`): a client key without its own
    `quota.maxInFlight` may have 64 requests running at once (streams and requests waiting
    for a provider included). One more answers `429` with `retry-after: 1` and
    `x-hive-quota-exceeded: maxInFlight`. A client that sends more than 64 requests at once
    with one key needs a higher value, or `quota.maxInFlight` on that key (`0` lifts the
    limit for the key).
  - `EMBERPATH_CLIENT_STALL_TIMEOUT_MS` (new, default `120000`): a relayed stream whose
    client takes no data for two minutes is cut and its connection closed. The timer runs
    only while data is waiting for the client, so a long generation whose client keeps
    reading is never cut.
  - `EMBERPATH_PROVIDER_QUEUE_MAX` now defaults to `512` (was `0`, no limit) and
    `EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS` to `3600000`, one hour (was `0`, no limit). A
    request turned away tries the next candidate provider or gets `503`, as before when the
    settings were set by hand. An installation that sets either value keeps its value.
  - `EMBERPATH_STREAM_MAX_LIFETIME_MS` (new, default `0`, off): an optional hard limit on how
    long a relayed stream may run.

- **Request bodies are read before routing.** On every route except the audio uploads and
  `/v1/decisions` (which already did this), a body that is declared as something other than
  JSON now gets `415`, and a body that is not one JSON object gets `400` from Emberpath
  instead of being passed to the provider. A JSON body without a content type, or with
  `text/plain` or `application/x-www-form-urlencoded` (what `curl -d` sends when no header is
  given), is still served, and is forwarded as `application/json`. A top-level field that
  spells `model` in another letter case (`Model`) gets `400`. Clients that send
  `Content-Type: application/json`, as the OpenAI SDKs and Ollama clients do, are unaffected.
- Native Ollama `/api/show` and `/api/pull` requests that name the model as `name` are now
  routed by that model, so a key with `allowedModels` can use them (they were refused) and
  model rules apply to them.
- Traces and metrics record the path of the route that served a request (`/v1/completions`),
  not a percent-encoded spelling of it.

- **Repeated wrong client keys are throttled.** `EMBERPATH_KEY_CHECK_FAILURE_LIMIT` (new,
  default `10`): after ten failed key checks in a minute for one key prefix from one client
  address, further keys with that prefix from that address get `429` with `retry-after`
  instead of `401` until the minute is over. Existing keys need no change, and a key that has
  passed its check since Emberpath started is never held back. A client that retries a wrong
  or revoked key in a loop now sees `429` after the tenth attempt. Behind a reverse proxy,
  list the proxy in `EMBERPATH_TRUSTED_PROXIES` so clients are told apart; `0` turns the
  limit off.

- **Shadow decision model.** Requests of a client key with an `allowedProviders` list or
  `tracePrivacy: "metadata-only"` are no longer sent to the shadow decision model; their
  traces show the `jev-decision` observation as skipped (`key_restricted`). Other keys are
  classified as before. Only installations with `HIVE_TYPESAFE_AI_KEY` or
  `HIVE_ROUTER_OPENROUTER_KEY` set are affected.

- `authSecretMasked` (and the Codex `accountIdMasked`) show less: at most a quarter of the
  value, up to four characters at each end, nothing of a value shorter than 16 characters,
  and always eight asterisks, whatever the length. A UI that shows the mask needs no change.

- `GET /api-docs/index`, `/api-docs/openapi.json` and `/api-docs/providers/<id>` (the older
  spelling of `/api/docs/...`) now need the `router:admin:read` permission, as `/api/docs`
  does. OS-mode operators and full-access roles are unaffected; an Oathweave-relayed session
  without that permission gets `403`.

- **Client request headers sent to providers are an allowlist.** Emberpath used to forward
  every request header except credentials, hop-by-hop and forwarding headers. It now
  forwards only known ones (content negotiation, `user-agent`, idempotency keys, trace
  context, `x-request-id`, the OpenAI, Anthropic and OpenRouter option headers, the Codex
  session headers and the SDKs' `x-stainless-*` headers; the README lists them). A client that relies on another header
  reaching its provider needs that name in `EMBERPATH_UPSTREAM_REQUEST_HEADER_ALLOW`, or
  `EMBERPATH_UPSTREAM_REQUEST_HEADERS=passthrough` for the old behaviour.

- **`HIVEMEM_INTERNAL_URL` with a HiveMem credential.** With `NODE_ENV=production` and
  `HIVE_ROUTER_MEMORY_PROXY_TOKEN` or `EMBERPATH_HIVEMEM_CLIENT_ID` set, Emberpath no longer
  starts when `HIVEMEM_INTERNAL_URL` is plain HTTP to an address that is not loopback: point
  it at HiveMem's HTTPS endpoint and trust its certificate with `HIVEMEM_CA_CERT_PATH`. The
  default (`http://127.0.0.1:18790`), any HTTPS address and the Hive suite's value are
  unaffected. Outside production the same configuration starts and logs a warning.
- **`SEED_CLIENT_API_KEY` shorter than 32 characters is no longer seeded** on a first start
  (startup logs a warning instead). A key that an earlier version seeded keeps working.

### Security

- **Identity administration through the console is authorized as the person, by Oathweave.**
  For an operator signed in through Oathweave, the IAM proxy and the actor lifecycle called
  Oathweave with Emberpath's own client token and an `x-hive-operator` header that said who the
  operator was; Oathweave had to believe the header, so whoever held the `hive-router` client
  secret could name any operator. Emberpath now exchanges the person's own Oathweave token
  (RFC 8693, `audience=oathweave`) and calls with the result: the subject is the person, the
  actor is `hive-router`, and Oathweave checks the grants the person holds now. The person's
  token is kept on the server for the admin session, in memory only, never in the cookie or
  the database. When no token can be had (no session held, Oathweave refuses the exchange,
  Oathweave unreachable) the call is not made; Emberpath never falls back to its client token
  for such an operator. A copy of `x-hive-operator` sent by a browser is dropped as before, and
  for an OS-mode operator the header only names the operator for Oathweave's audit trail.
- The HiveMem admin credential could be sent over plain HTTP to another host, and a short
  `SEED_CLIENT_API_KEY` became a guessable client key. See the two upgrade notes above.
- Headers that a proxy or identity layer in front of Emberpath adds to a request (a signed-in
  user name, an internal tenant) were forwarded to the provider with everything else that was
  not on a short list of refused names. Only known request headers are forwarded now.
- The `/api-docs/*` paths answered any signed-in admin session, without the permission that
  `/api/docs/*` asks for. Both now go through the same permission check.
- The masked form of a stored provider secret showed its first and last four characters
  whatever its length, which was most of a short secret, and its exact length. It now shows
  at most a quarter of the secret and a fixed-width mask.
- With the shadow decision model on, the prompt of every text request was sent to the
  decision service, also for a client key restricted to certain providers or set to keep
  bodies out of traces. Such keys are now left out.
- A request with a wrong client key that shares the first 8 characters of a stored key ran
  the slow scrypt check every time, so anyone who knew a key prefix could keep the gateway's
  thread pool busy. Failed checks are now limited per key prefix and client address.
- A route rule that matches on `models` did not apply to a request whose JSON body was sent
  with a non-JSON content type, and a rule that matches on `paths` did not apply to a
  percent-encoded spelling of the path (`/v1/completion%73`); both reached the provider.
  Rules now see the parsed body and the routed path, and the routed path is the one sent
  upstream.
- One client key could hold every `concurrency` slot of a provider by opening streams and not
  reading them, and requests waiting for a slot queued without limit. A stream whose client
  stops reading is now cut after `EMBERPATH_CLIENT_STALL_TIMEOUT_MS` and its slot freed, a
  key has a default in-flight limit, and the provider wait queue is bounded by default. A cut
  is recorded on the trace as a `stream.cut` event.
- A client key with a spend budget could stream without `stream_options.include_usage`, or
  use a native Ollama route, and have the request count as nothing. Streams now ask the
  provider for usage, native Ollama generations are charged the token counts Ollama reports
  (`prompt_eval_count`, `eval_count`), and an answer without reported usage is charged an
  estimate.
- A client key with `allowedModels` could reach a model outside its list by naming an
  allowed model in the body and a routing trait that resolves elsewhere. The key's list is
  now checked against the name the request routes by. A key that lists an alias can now also
  use it as a trait, which was refused before.
- `GET /api/tags` and `GET /api/ps` list only the models a key with `allowedModels` may use.
  They showed such a key every model on the Ollama backend.
- The Oathweave key set (`OATHWEAVE_JWKS_URL`) is read with a size limit. Emberpath builds on
  `@hivemagnus/hive-common` 0.12.1 (was 0.11.1), whose verifier reads at most 256 KiB of the
  answer and checks that it is a key set before using it. Before, the checks of an Oathweave
  bearer token on the admin API and of a step-up proof read an answer of any size, so the
  identity endpoint, or whatever answered in its place, could exhaust memory. A larger or
  malformed answer now counts as keys unavailable: the bearer token is refused (`401`) and
  `POST /api/auth/step-up` answers `503 REAUTH_UNAVAILABLE`, as when the endpoint is down. The
  security exporter check already had the limit. A token whose `act` (delegation) claim is
  malformed is refused as well; Oathweave never issues one. Nothing to configure.

## [2.13.2] - 2026-12-02

- No database migration and no setting changes; a Hive suite upgrade does not need `--allow-migrations` for Emberpath. Behaves exactly as 2.13.1.

### Security

- Security: OpenSSL 4.0.4 in the image (CVE-2026-107494, CVE-2026-124709). No behaviour change.
  The image now builds on the `hive-node-runtime` 26.13.1-2 runtime image, which carries
  `openssl-4.0`, `openssl-4.0-libssl` and `openssl-4.0-libcrypto` 4.0.4-r0.

## [2.13.1] - 2026-12-01

- No database migration and no setting changes; a Hive suite upgrade does not need `--allow-migrations` for Emberpath. Behaves exactly as 2.13.0.

### Security

- The container image and the package lock carry `cross-spawn` 7.1.2 instead of 7.0.6,
  removing GHSA-ghv9-86vm-4v8m (CVE-2026-137199: command injection when spawning batch files
  on Windows, fixed in 7.1.0). It arrives through Prisma (`prisma` → `@prisma/dev` →
  `foreground-child`), whose range already allows 7.1.x, so only the lock changed. The Linux
  image was not exploitable, but it shipped the flagged package version.

## [2.13.0] - 2026-11-30

- No database migration; a Hive suite upgrade does not need `--allow-migrations` for Emberpath. Requests without `emberpath_telemetry` behave exactly as in 2.12.0.

### Added

- Optional cognitive signals, opted into per request with an `emberpath_telemetry` object in
  the body of a non-streaming `/v1/chat/completions` or `/v1/completions` request
  (`logprobs`, `topLogprobs` 1–20, `stabilitySamples` 0–4, `reasoningBudget`). The answer
  gains `emberpath_cognitive_signals` (schema `emberpath-cognitive-signals/1`) and the header
  `x-emberpath-cognitive-signals: attached`, and the trace a `telemetry.cognitive_signals`
  event (token text left out). Signals: mean and minimum token log probability with the
  lowest-margin tokens, renormalized top-k entropy, agreement across extra samples from the
  same provider (exact match rate and word-set similarity), and reasoning tokens against the
  requested `reasoning.max_tokens` or `thinking.budget_tokens`. Each carries a provenance
  label (`observed`, `inferred` or `self-reported`) and the provider and model; a signal a
  provider cannot give is `unavailable` with a reason, never filled in. Log probabilities are
  requested from OpenAI-compatible providers (llama.cpp, vLLM, generic, OpenAI, OpenRouter);
  a provider that refuses them is asked again without them. Stability samples are reserved
  and charged to the client key with the answer, never fail over or touch circuit breakers,
  and telemetry requests bypass the response cache. The field is never forwarded upstream,
  and requests without it are unchanged. See `docs/COGNITIVE_SIGNALS.md`, which also notes
  what activation-level telemetry from llama.cpp would need.

### Changed

- CI fails when a document names a version that is no longer current
  (`npm run check:doc-versions`): Emberpath image tags, links into a Hive suite release, and
  "Hive X.Y.Z pins …" claims, which name no version because the signed suite release manifest
  is their only source. `CHANGELOG.md` and the retired 1.x launcher's documents are exempt.
- The README names the HiveMem release that added `rename-agent` as a minimum (1.9.0 or later).

### Fixed

- The pre-push hook also skips commits the push target already has when the remote branch
  exists, so a branch rebased onto, or merged with, a main that holds an already-published
  flagged commit can be pushed. New commits in the push are still checked. Repository tooling
  only; nothing to do when upgrading.
- The private-data check (`scripts/check-private-data.sh`) fails closed. A commit-message input
  large enough to fill a pipe, such as a new branch's whole history at pre-push, passed even when
  it named a private term: `grep -q` exited early and the resulting SIGPIPE read as "no match". An
  unreadable denylist, message file or staged file, or an invalid pattern, now stops the check
  (exit 2) instead of passing.
- The pre-push hook checks outgoing commits only: a new branch is compared with the push target's
  remote-tracking branches, so a commit that removes an already-published term can be pushed
  without bypassing the hooks.
- The private-data check also checks commit-message lines that start with `#` (git keeps them with
  `-m`), lists files NUL-separated so non-ASCII names are checked, validates each `.private-terms`
  line as a pattern of its own, strips carriage returns from it, exits 2 when it is a directory or
  a dangling link, and reports an unreadable file without its name. The pre-push hook counts only
  the push target's tracking branches as published; a push to a URL rather than a configured
  remote checks the whole history.
- `scripts/privacy-fail-closed.test.sh` (run in CI) covers 50 MB messages, 3000-commit pushes and
  a removal-only push with a test-only term. Repository tooling only; nothing to do when upgrading.

## [2.12.0] - 2026-11-28

### Upgrade notes

- **Oathweave client secrets go over HTTPS only, loopback included.** With
  `HIVE_ROUTER_IAM_CLIENT_SECRET` or `EMBERPATH_HIVEMEM_CLIENT_ID` set, startup (and
  `hive-router check`) now refuses a plain-HTTP `HIVE_IAM_INTERNAL_URL` or
  `EMBERPATH_HIVEMEM_TOKEN_URL` even on a loopback address such as `http://127.0.0.1:4200`, which
  is also the default of `HIVE_IAM_INTERNAL_URL`. Up to 2.11 plain HTTP was accepted on loopback.
  Serve Oathweave over HTTPS and point these settings at it (trust its certificate with
  `HIVE_ROUTER_IAM_CA_CERT_PATH` or `NODE_EXTRA_CA_CERTS`). The Hive suite already uses
  `https://oathweave:4200`, so suite installs have nothing to do.
- **`HIVE_ROUTER_IAM_ISSUER` is deprecated** for the security exporter. Set
  `OATHWEAVE_NATIVE_ISSUERS` (comma-separated native issuer names, such as `hive-iam`) instead, or
  `OATHWEAVE_ISSUER` for an https issuer. The old name keeps working while its replacement is
  unset, and Emberpath logs a one-time warning at startup when it is set. Unset, the default
  `hive-iam` still applies. `HIVE_ROUTER_IAM_AUDIENCE`, `HIVE_ROUTER_SECURITY_EXPORTER_CLIENT_ID`
  and the `HIVE_ROUTER_IAM_JWKS_*`, `_CA_CERT_PATH` and `_ALLOW_INSECURE_TLS` settings keep their
  names.
- **The security exporter's key set must be HTTPS.** It is read from `OATHWEAVE_JWKS_URL` when set,
  otherwise from `HIVE_IAM_INTERNAL_URL`'s `/api/v1/oauth/jwks` as before. A plain-HTTP key set
  URL (loopback included) no longer starts a fetch: `GET /api/security/events` answers `503` and
  Emberpath logs the problem once. Startup is not affected, since the exporter is optional.
- **`HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS` may exceed `HIVE_ROUTER_IAM_JWKS_REFRESH_MS` by at most one
  day** (86 400 000 ms), HiveCommon's cap on serving keys after a failed refresh. Startup (and
  `hive-router check`) refuses a larger gap and names `HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS`. The defaults
  (300 000 / 900 000) and every gap up to a day are unaffected.
- No database migration: the schema is unchanged from 2.11.0, so a Hive suite upgrade does not
  need `--allow-migrations` for Emberpath. The Hive suite controller writes
  `OATHWEAVE_NATIVE_ISSUERS` only for Emberpath 2.12.0 and later. A downgrade to 2.11.0 ignores
  `OATHWEAVE_NATIVE_ISSUERS` and falls back to `HIVE_ROUTER_IAM_ISSUER` (default `hive-iam`).
- `@hivemagnus/hive-common` moves from 0.10.0 to 0.11.1 (bundled in the image); works with
  HiveXUI 0.15.0 and Oathweave 2.7.0 as pinned by Hive suite 3.15.3.

### Changed

- The security exporter (`GET /api/security/events`) verifies its Oathweave tokens with HiveCommon's
  shared verifier (`@hivemagnus/hive-common/oathweave`) instead of its own JWT and JWKS code. The
  key set validation, the refresh and rotation metrics, the key-age health status, the CA pinning
  through `HIVE_ROUTER_IAM_CA_CERT_PATH`, and the refresh interval and maximum key age stay. The
  check is stricter in a few ways a real Oathweave token already meets: exactly one audience (an
  audience list is refused), a lifetime of at most 15 minutes, no `sessionId` claim, string
  `permissions` and `roles`, and the key set request never follows a redirect. It now also accepts
  `OATHWEAVE_ISSUER`, besides the native issuer, for the exporter client. A token whose key is not
  in the key set after a failed refresh is refused (`401`) rather than answered with `503`.
- `@hivemagnus/hive-common` is now `^0.11.1`. The security exporter's key refresh is HiveCommon's:
  keys are refetched every `HIVE_ROUTER_IAM_JWKS_REFRESH_MS` (`jwksCacheMaxAgeMs`), and a failed
  refresh serves the last good keys while they are at most `HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS -
  HIVE_ROUTER_IAM_JWKS_REFRESH_MS` old (`jwksStaleIfErrorMs`), then trusts them one more interval, so
  no key set is trusted past `HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS`, as before. Emberpath's own last-good
  key cache is gone; the refresh-failure, rejected-rotation, trusted-key and key-age metrics and the
  health status are fed from the verifier's `onJwksRefresh`/`onJwksError` reports with the same names,
  labels and reasons. Emberpath's stricter key set check (RS256 RSA keys only, at most 32, safe key
  IDs, 256 KiB) and the `HIVE_ROUTER_IAM_CA_CERT_PATH` pinning stay in its JWKS fetch.
- Without an https issuer (no `OATHWEAVE_ISSUER` and a native `HIVE_ROUTER_IAM_ISSUER`), the exporter's
  verifier is a service-only verifier of native-issuer tokens; the `https://oathweave.invalid/`
  placeholder issuer is gone. Which tokens are accepted does not change.

## [2.11.0] - 2026-11-27

### Upgrade notes

- **Step-up is only for writes.** Reads under `/api/client-keys` (list, usage),
  `/api/iam/clients`, `/api/iam/roles`, `/api/iam/password-policy` and `/api/hive/actors` no
  longer answer `403 STEP_UP_REQUIRED` once the sign-in is more than 15 minutes old; they need
  only the read permission, so HiveXUI's API Keys page stops asking people to verify their
  identity. Writes on those paths, and upgrade plan and apply, still need a recent sign-in.
  Nothing to do.
- **Identity writes through the IAM proxy now need a recent sign-in.** Writes under
  `/api/iam/users`, `/api/iam/service-accounts`, `/api/iam/system-users`, `/api/iam/groups` and
  `/api/iam/enrollments` on Emberpath's admin API answer `403 STEP_UP_REQUIRED` when the caller's
  sign-in or step-up is older than `EMBERPATH_RECENT_AUTH_SECONDS` (15 minutes by default).
  Automation that drives these through Emberpath with a long-lived admin session must confirm a
  sign-in first (`POST /api/auth/step-up`, or `POST /api/auth/reauthenticate` in OS mode) or call
  Oathweave directly with its own credentials. Revoking sessions and tokens and the PAM shim's
  `POST /api/iam/system-users/check` stay ungated. HiveXUI is not affected: it sends `/api/iam/*`
  to Oathweave, not to Emberpath, and resource tokens were already refused on this proxy
  (`PRODUCT_API_REQUIRED`).
- **New setting `EMBERPATH_RECENT_AUTH_SECONDS`** (default `900`, 60-43200). The default keeps
  the 15-minute rule, so there is nothing to set; a value outside the range fails configuration
  validation (`hive-router check` reports it and startup refuses it). The Hive suite controller
  does not need to set it.
- No database migration: the schema is unchanged from 2.10.0, so a Hive suite upgrade does not
  need `--allow-migrations` for Emberpath. A downgrade to 2.10.0 keeps working: it brings back the
  step-up on reads, drops it from those identity writes and ignores
  `EMBERPATH_RECENT_AUTH_SECONDS` (step-ups held in memory are lost on the restart anyway).
- Dependencies are unchanged from 2.10.0 (`@hivemagnus/hive-common` 0.10.0, bundled in the
  image); works with HiveXUI 0.14.0 and Oathweave 2.7.0 as pinned by Hive suite 3.15.1.

### Added

- `EMBERPATH_RECENT_AUTH_SECONDS` (default `900`, 60-43200): how long a sign-in or step-up
  counts as recent for credential and policy changes. The default keeps the 15-minute rule; the
  step-up answer's `recentUntil` follows the setting.

### Changed

- Credential and identity writes that were never gated now need a recent sign-in, like client
  keys, roles and the password policy already did: through the IAM proxy, creating, changing or
  deleting people, service accounts and system users, assigning or removing their roles, locking
  and unlocking, password rotation, service-account key rotation, group changes (members, roles)
  and agent enrollments (enroll, rotate, disable, resume, receipts). Revoking sessions and tokens
  and the PAM shim's `POST /api/iam/system-users/check` stay ungated; reads stay ungated.

### Fixed

- Reads no longer ask for a step-up. `GET` and `HEAD` under `/api/client-keys` (list, usage),
  `/api/iam/clients`, `/api/iam/roles`, `/api/iam/password-policy` and `/api/hive/actors` answered
  `403 STEP_UP_REQUIRED` once the sign-in was more than 15 minutes old, so opening HiveXUI's API
  Keys page asked people to verify their identity. They now need only the read permission; none
  of them returns secret material (a new key is shown once, in the answer to the write that
  issued or rotated it). Every write on those paths, and upgrade plan and apply, still needs a
  recent sign-in.

## [2.10.0] - 2026-11-26

### Upgrade notes

- **The Oathweave password relay is off.** With `HIVE_ROUTER_AUTH_MODE=iam-oidc`,
  `POST /api/auth/login` and `POST /api/auth/reauthenticate` now answer `410 Gone`
  (`PASSWORD_RELAY_DISABLED`) unless `EMBERPATH_PASSWORD_RELAY=true`. OS mode (PAM, the
  default) is unchanged. Existing admin sessions and `GET /api/auth/me` keep working.
  - **Standalone `iam-oidc` installations** whose operators still sign in to Emberpath with
    their Oathweave password must set `EMBERPATH_PASSWORD_RELAY=true` before upgrading to keep
    doing so. The relay is deprecated (answers carry `Deprecation`, `Sunset: Mon, 31 May 2027`
    and `Link: rel="deprecation"` headers) and is removed in the next major release; move those
    operators to HiveXUI with Oathweave browser sign-in.
  - **Hive suite installations** sign in through HiveXUI with Oathweave and get the setting from
    the Hive suite controller (Hive 3.15.1 sets it on post-upgrade); nothing to set by hand.
- **Step-up uses ID tokens.** Credential and policy changes still need a sign-in from the last
  15 minutes; HiveXUI 0.14.0 and later confirm it through the new `POST /api/auth/step-up`
  endpoints with a fresh Oathweave ID token instead of a password. Older HiveXUI releases used
  the password re-authentication, which now answers `410` in `iam-oidc` mode unless the relay is
  on, so upgrade HiveXUI alongside Emberpath. Step-ups are kept in memory: after an Emberpath
  restart, step up again before the next credential or policy change.
- New settings and defaults: `EMBERPATH_PASSWORD_RELAY` (`false`),
  `EMBERPATH_STEP_UP_MAX_AGE_SECONDS` (`300`, 1-3600) and `EMBERPATH_STEP_UP_AUDIENCES`
  (`hivexui-emberpath`). Step-up needs Oathweave browser sign-in configured
  (`OATHWEAVE_ISSUER` and `OATHWEAVE_JWKS_URL`); otherwise it answers `503`
  `STEP_UP_UNAVAILABLE`.
- No database migration: the schema is unchanged from 2.9.0, so a Hive suite upgrade does not
  need `--allow-migrations` for Emberpath, and a downgrade to 2.9.0 keeps working (it ignores the
  new settings; step-ups held in memory are lost on the restart anyway).
- Requires `@hivemagnus/hive-common` 0.10.0 (bundled in the image).

### Added

- `POST /api/auth/step-up/challenge` and `POST /api/auth/step-up {"idToken"}`: confirm a recent
  sign-in with a fresh Oathweave ID token instead of a password. The challenge hands out a
  single-use nonce for the authorization request (`prompt=login` or `max_age`); the ID token must
  carry it, and its `auth_time` must not be older than the challenge. It is verified with HiveCommon's recent-authentication check (signature,
  issuer, an audience in `EMBERPATH_STEP_UP_AUDIENCES`, default `hivexui-emberpath`, lifetime,
  the caller's subject and session, and `auth_time` within `EMBERPATH_STEP_UP_MAX_AGE_SECONDS`,
  default 300). The session's credential and policy changes then count from that `auth_time`,
  with the same 15-minute rule as before. Refusals are `401` `REAUTH_REQUIRED`, `REAUTH_STALE` or
  `REAUTH_INVALID` with a `reason`.
- `EMBERPATH_PASSWORD_RELAY`, `EMBERPATH_STEP_UP_MAX_AGE_SECONDS` and
  `EMBERPATH_STEP_UP_AUDIENCES` settings.

### Deprecated

- The `iam-oidc` password relay of `POST /api/auth/login` and `POST /api/auth/reauthenticate`
  (off by default, see above): answered with `Deprecation`, `Sunset` and
  `Link: rel="deprecation"` headers in that mode and described as deprecated in the OpenAPI
  document. Removed in the next major release.

## [2.9.0] - 2026-11-26

### Upgrade notes

- No database migration: the schema is unchanged from 2.8.0, so a Hive suite upgrade does not
  need `--allow-migrations` for Emberpath, and a downgrade to 2.8.0 keeps working with no
  configuration change.
- Oathweave token endpoints must be HTTPS; plain HTTP is accepted only for a loopback address
  (`127.0.0.0/8`, `::1`, `localhost`), in every `NODE_ENV` (before, only production required
  HTTPS, and only for the HiveMem client). Startup and `hive-router check` now stop with a
  message naming the setting when `EMBERPATH_HIVEMEM_CLIENT_ID` is set and
  `EMBERPATH_HIVEMEM_TOKEN_URL` (default `HIVE_IAM_INTERNAL_URL/api/v1/oauth/token`) is plain
  HTTP off loopback, or when `HIVE_ROUTER_IAM_CLIENT_SECRET` is set and `HIVE_IAM_INTERNAL_URL`
  is. Point them at Oathweave over HTTPS (in the Hive suite, `https://oathweave:4200`, which
  suite installs already use) and trust its certificate with `HIVE_ROUTER_IAM_CA_CERT_PATH` or
  `NODE_EXTRA_CA_CERTS`. A standalone Oathweave container serving plain HTTP on a Docker network
  needs TLS first (see the updated container example in the README).

### Changed

- The HiveMem service credential and the IAM proxy's own client token now come from HiveCommon's
  Oathweave service-token provider (`createServiceTokenProvider`): fetched on first use, shared
  between concurrent callers, refreshed before expiry while the current token keeps serving,
  backed off after a failure, and the token response is size- and time-bounded with no redirects
  followed. `HIVE_ROUTER_IAM_CA_CERT_PATH`, when set, stays the only CA trusted for those
  requests. The IAM proxy token now also renews itself when Oathweave refuses it (one retry for
  Emberpath's own IAM reads and writes), and backs off instead of fetching a token per request
  when a freshly issued one is refused, as the HiveMem credential already did.

- Dependabot now opens one grouped weekly pull request (group `hivemagnus`) for `@hivemagnus/*` package updates, so suite package bumps arrive together. Repository configuration only; nothing to do when upgrading.

### Security

- The repository privacy checks (`scripts/check-private-data.sh` and `scripts/scan-secrets.sh`) now report a finding as `path:line: rule` and never print the matching text or the line around it, so a failing check cannot copy a private term or a credential into a public CI log. A path that itself contains a private term is shown as `(path redacted)`. Exit codes are unchanged, and `scripts/privacy-output.test.sh` (run in CI) plants fake values and checks they stay out of the output. Repository tooling only; nothing to do when upgrading.

## [2.8.0] - 2026-11-26

### Upgrade notes

- No database migration: the schema is unchanged from 2.7.0, so a Hive suite upgrade does not
  need `--allow-migrations` for Emberpath, and a downgrade to 2.7.0 keeps working (the new
  per-key `quota` and allowlist metadata fields are then ignored).
- Anthropic providers now receive `stream: true` requests unless their capabilities set
  `streaming: false`. Review provider concurrency and budgets where Anthropic was previously
  skipped for streamed traffic.
- Behind a reverse proxy that is not on the same host (such as Hive's ingress), set
  `EMBERPATH_TRUSTED_PROXIES` to that proxy (an IP, CIDR range or host name) so admin sign-in
  throttling and the address forwarded to Oathweave use the real client instead of the proxy.
  The default `loopback` trusts `X-Forwarded-For` only from a proxy on the same host.
- API clients now get only an allowlist of upstream response headers (content and retry
  headers); the upstream `x-request-id` and `x-ratelimit-*` headers arrive renamed under
  `x-emberpath-upstream-`, and headers such as `server`, `cf-ray` and
  `openai-organization` are no longer relayed. Set
  `EMBERPATH_UPSTREAM_RESPONSE_HEADERS=passthrough` to keep the old behaviour, or list extra
  names in `EMBERPATH_UPSTREAM_RESPONSE_HEADER_ALLOW`.
- A routing denial (`403`) no longer returns `route_decision`; the body is
  `{"error": "<reason>"}` and the full decision stays on the trace.
- Writes through the IAM proxy need IAM permissions: `/api/iam/groups` needs
  `iam:groups:write`, `/api/iam/enrollments` `iam:sa:write` (reads `iam:sa:read`),
  `/api/iam/tokens/introspect` `iam:tokens:introspect`, `/api/iam/tokens/revoke*`
  `iam:sessions:revoke`, and any other IAM write `iam:admin:write`. Before, these fell through
  to `router:admin:write`. Full-access roles and OS sign-in are unaffected.
- Provider circuit breakers now forget failures older than one minute, so occasional
  failures no longer add up to an open circuit.

### Added

- Optional exact-match response cache (`EMBERPATH_RESPONSE_CACHE_TTL_MS`, off by default,
  with `EMBERPATH_RESPONSE_CACHE_MAX_ENTRIES` and `EMBERPATH_RESPONSE_CACHE_MAX_BYTES`) for
  deterministic, non-streaming requests: `temperature: 0` chat completions, completions and
  Responses API calls, and embeddings. Entries are per client key and exact request body.
  A hit answers with `x-emberpath-cache: hit`, is traced with a `cache.hit` event and the
  source trace, and charges no tokens or spend.
- Per-key rate and concurrency limits in the key's `quota` metadata: `requestsPerMinute`
  and `tokensPerMinute` (rolling 60 seconds, from the reservation ledger, `429` with
  `retry-after: 60`) and `maxInFlight` (requests running at once, streams included, per
  process). One runaway key can no longer fill a provider's slots for every other key.
- Per-key USD budgets: `quota.dailyCostUsd` and `quota.monthlyCostUsd` (UTC) stop a key once
  its spend from operator-declared provider prices reaches the budget. Requests without a
  known cost count as nothing. `GET /api/client-keys/:id/usage` reports `dayCostUsd` and
  `monthCostUsd` and warns at `warnAtPercent`.
- Per-key model and provider allowlists: `allowedModels` (names or `prefix*`) and
  `allowedProviders` (slugs or IDs) in the key's metadata are enforced on every inference
  route, including `/v1/decisions`, and filter `GET /v1/models`. A refused request gets `403`
  and a `DENIED` trace.
- `EMBERPATH_TRUSTED_PROXIES` (default `loopback`): the admin listener reads the client
  address from `X-Forwarded-For`, right to left, when the socket peer is a listed proxy. The
  sign-in and re-authentication throttles, the admin session's recorded address and the
  `X-Forwarded-For` sent to Oathweave and HiveMem use it; anything a caller wrote into the
  header ahead of the trusted hops is ignored. Before, all of these used the socket peer, so
  every client behind a proxy shared one sign-in throttle.

### Fixed

- Actor onboarding, rotation and disable send the signed-in operator as `x-hive-operator`
  on their writes to Oathweave, which refuses writes made with Emberpath's client token
  without it (`ROUTER_OPERATOR_REQUIRED`). Without this, disabling an actor (the containment
  path) failed against current Oathweave.
- A streamed Anthropic answer that ends before Anthropic's final usage count (the client went
  away, the idle timeout hit, or the upstream closed early) no longer reports the
  placeholder output count from `message_start` as its usage. Its usage is unknown, so a key
  with token budgets keeps its reservation instead of being refunded.
- Anthropic providers accept `stream: true` requests by default (their default capabilities
  said `streaming: false`, so streamed requests were never routed to them unless an operator
  overrode it).
- An Anthropic stream that opens with an error event (such as `overloaded_error`) becomes an
  HTTP error (`529` for overloaded, otherwise `503`) before anything reaches the client, so it
  counts against the provider's circuit and fails over like any other upstream error.
- An Anthropic stream that ends without `message_stop` now ends with an error event
  (`upstream_incomplete`; `response.failed` for the Responses API) instead of closing as if it
  were complete.
- Responses API streams from Anthropic providers announce each text part with
  `response.content_part.added` and `.done` (OpenAI SDK stream helpers need them), and
  `response.completed` lists the same items, with the same IDs and order, that the stream
  announced.
- A circuit breaker ignores late results from requests that started before the circuit last
  opened, so a slow request finishing during a half-open trial can neither reopen nor close it.
- A client that disconnects is noticed reliably: inference requests follow the inbound
  request's abort signal instead of a clone's, which could stop following it once the clone
  had been garbage-collected, so retries, backoff waits and failover went on for a caller
  that had gone.
- A provider's circuit breaker counts failures in a rolling window
  (`EMBERPATH_CIRCUIT_WINDOW_MS`, default 60 s) instead of until the next success, and has a
  real half-open state: after the open period (`EMBERPATH_CIRCUIT_OPEN_MS`, default 30 s) one
  trial request goes through while others skip the provider, and its result closes or reopens
  the circuit. The threshold is `EMBERPATH_CIRCUIT_FAILURE_THRESHOLD` (default 3).
- The wait for a provider's `concurrency` slot can be bounded: `EMBERPATH_PROVIDER_QUEUE_MAX`
  caps the waiting requests and `EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS` the wait (both default
  to `0`, no limit). A request turned away tries the next candidate provider without counting
  against the busy provider's circuit. `/v1/decisions` requests that disconnect while waiting
  now leave the queue too, and a provider whose `concurrency` changed gets a slot pool of the
  new size.
- A routing denial no longer returns the full routing decision (candidate providers, rule
  names, observations) to the client key.
- Admin writes to IAM groups, enrollments, tokens and other IAM routes need IAM permissions
  instead of `router:admin:write`. The default `HIVE_ROUTER_IAM_PROXY_SCOPES` also asks for
  `iam:groups:read` and `iam:groups:write`.
- Upstream response headers are relayed from an allowlist (`EMBERPATH_UPSTREAM_RESPONSE_HEADERS`).
- Ollama's native `/api/chat` and `/api/generate` accept `options.num_predict` (a positive
  integer) as the explicit output maximum that token budgets require. Native routes that
  generate nothing (`/api/tags`, `/api/ps`, `/api/show`, `/api/embed`, `/api/embeddings`,
  `/api/pull`, and vLLM `/tokenize`, `/detokenize`, `/version`) no longer need one and reserve
  only the request size.

### Changed

- Requires `@hivemagnus/hive-common` 0.7.0. The trusted-proxy client address uses HiveCommon's
  `rate-limit` parser and right-to-left resolver (Emberpath adds host names and `none`), so
  `EMBERPATH_TRUSTED_PROXIES` also accepts the `private` and `linklocal` presets.
- CI runs the gates on Node 24 and on Node 26, the runtime major of the published image.
- Every third-party GitHub Action in CI and in the image release workflow is pinned by
  commit SHA (checkout and setup-node move to v7).

### Performance

- A client key that passed its scrypt check is matched by its SHA-256 digest for
  `EMBERPATH_API_KEY_CACHE_TTL_MS` (default 60 s), so inference requests no longer run scrypt
  on the libuv thread pool every time. The key's row is still read per request, so disabling,
  deleting, expiring or rotating a key still applies at once.
- A key's `lastUsedAt` is written at most once per `EMBERPATH_KEY_LAST_USED_INTERVAL_MS`
  (default 60 s) instead of on every request, which cuts SQLite write contention with traces.
  `lastUsedAt` can now be up to a minute behind; `0` restores per-request writes.
- `GET /v1/models` keeps each provider's live model list for `EMBERPATH_MODELS_CACHE_TTL_MS`
  (default 5 s) and shares one upstream request among concurrent calls, so polling clients
  no longer fan out a request to every backend each time. `0` restores the old behaviour.

## [2.7.0] - 2026-11-26

### Upgrade notes

- `POST /api/pull` now needs a client key whose scopes include `ollama:manage` (or `*`).
  Keys without a scope list, and scoped keys that only hold `models:read` and
  `inference:write` (such as agent keys), now get `403` there. Grant `ollama:manage` to the
  keys that should make an Ollama backend download models; other routes are unchanged.
- Clients of `/api/auth/login` and `/api/auth/reauthenticate` with Oathweave sign-in should
  handle `401` with code `MFA_REQUIRED` (it lists the account's methods) and retry with
  `mfaCode`. Before, such accounts got `Invalid credentials`.
- A provider's `timeoutMs` is now a per-wait idle timeout (headers, then each body chunk),
  and its `concurrency` limits running streams. Review both on providers that serve long
  streams.

### Fixed

- Anthropic providers stream and use tools. A `stream: true` request is sent to Anthropic
  as a stream and relayed as OpenAI `chat.completion.chunk` events (or Responses API
  events), ending with `[DONE]` and, when `stream_options.include_usage` is set, a usage
  chunk. OpenAI `tools`, `tool_choice` and `parallel_tool_calls` become Anthropic tools;
  `tool_use` answers become `tool_calls` (or `function_call` output items) with the
  `tool_calls` finish reason; assistant `tool_calls` and `role: "tool"` messages become
  `tool_use` and `tool_result` blocks with their IDs. The Responses API `input`,
  `instructions`, `function_call` and `function_call_output` items are read, and
  `max_completion_tokens`, `top_p` and `stop` are passed on. Without an explicit maximum
  the output allowance is 4096 tokens (was 1024), matching the quota reservation.
- A provider's `timeoutMs` no longer cuts long streams. It now bounds the wait for the
  response headers and then each wait for the next body chunk, not the whole body.
- A provider's `concurrency` slot is held until the response body has ended (or the client
  went away), so it limits running streams, not just header waits. A request whose client
  disconnects while it waits for a slot leaves the queue without calling the provider.
- A request that no provider answered (every candidate failed, or none was available) no
  longer keeps its token reservation against the client key's daily and monthly caps.
- `POST /api/pull` needs the `ollama:manage` (or `*`) client key scope; a key without a
  scope list may no longer make an Ollama backend download models.
- Oathweave password sign-in (`HIVE_ROUTER_AUTH_MODE=iam-oidc`) works for accounts with
  multi-factor authentication: `/api/auth/login` answers `MFA_REQUIRED` with the account's
  methods instead of `Invalid credentials`, and accepts `mfaCode` (a TOTP or recovery code),
  as does `/api/auth/reauthenticate`. A correct password awaiting its second factor is not
  counted as a failed attempt. The two Oathweave sessions each sign-in opened are now ended
  once it completes, and the client address is sent as `X-Forwarded-For` so an Oathweave that
  trusts Emberpath as a proxy limits sign-in attempts per client.
- The README no longer names a stale suite pin.

## [2.6.0] - 2026-11-24

### Added

- Traces link to agent executions. On the inference plane Emberpath records the caller's
  `x-hive-execution` context (HiveCommon execution context v1), its `x-request-id` and its
  `traceparent` in new nullable `Trace` columns: `executionRootRef`, `executionSelfRef`,
  `executionParentRef`, `executionJson`, `clientRequestId` and `inboundTraceparent`. This is
  attribution only: Emberpath still generates its own request ID, `actorId` still comes from
  the client key, and routing, quotas and access never read it. Invalid or oversized values
  are ignored, never rejected. A context whose Ardent instance disagrees with the key's actor
  is stored with `asserted_by: "client"`.
- `GET /api/traces` accepts `executionRoot`, `executionTask` (a self-reference prefix; a task
  reference also matches its attempts) and `executionParent`, paged as `{data, nextCursor}`.
  With any of them each trace also carries `execution` and `attempts[]`
  (`{providerId, attempt, status?, delayMs?, retryAfterMs?, failover, outcome}`, every
  upstream attempt including retries and failover). Responses without an execution filter keep
  their shape: the new columns are not added to them, to telemetry or to incidents. The model
  admin contract adds `traceExecutionSchema`, `traceAttemptSchema` and the three filters.
- Retries back off. Between attempts on the same provider Emberpath waits a full-jitter
  exponential backoff (250 ms doubling to 2 s), or the upstream `Retry-After` when longer. A
  `Retry-After` over 10 s, or a wait that would pass the deadline, moves to the next provider
  immediately. The deadline is the earlier of the new `EMBERPATH_REQUEST_DEADLINE_MS`
  (default 300000) after arrival and the execution's `deadline_ms`; no retry or failover
  starts after it. A client disconnect during a wait stops every further attempt without a
  circuit-breaker penalty. `/v1/decisions` follows the same rules.
- Every inference-plane answer carries `x-hive-retry`: `exhausted` when Emberpath already
  retried or failed over (or the upstream answered `exhausted`) and the answer is still a
  `5xx`, `429` or `408`, otherwise `none`. An upstream that answers `exhausted` is not retried.
  Provider failure events record `attempt`, `status`, `delayMs`, `retryAfterMs`, `outcome` and
  `failover`; a disconnect during a wait records `request.aborted`.
- `GET /health` on both planes lists `capabilities`: `emberpath.execution-trace.v1` and
  `retry-signal.v1`.
- Router data format `managed-format-3` adds the six `Trace` columns and the
  `(executionRootRef, createdAt)` and `(executionSelfRef)` indexes. It is additive and fast;
  apply it with `emberpath migrate` (or `HIVE_AUTO_MIGRATE=true`) when upgrading.

### Changed

- Emberpath no longer forwards the suite-internal `x-hive-execution` and `x-hive-retry` request
  headers to upstream providers. Upstreams can be third-party model APIs, and the execution
  context carries internal node, profile and task references. The redacted inbound copy is
  still stored with the trace's request headers.
- Same-provider retries also accept the standard `Idempotency-Key` header, not only
  `X-Idempotency-Key`.
- The failover counter metric counts a move to the next provider once, instead of once per
  failed attempt while a later provider existed.
- Depend on `@hivemagnus/hive-common` ^0.6.0 for the execution context and retry helpers.

## [2.5.4] - 2026-11-20

### Security

- The container image carries `effect` 3.22.1 instead of 3.20.0, removing CVE-2026-121707
  (a ReDoS in `Schema.TemplateLiteral`, fixed in 3.22.1). Prisma 7 pins `effect` exactly 3.20.0
  through `@prisma/config`, so an npm `overrides` entry forces 3.22.1. Its only consumer is the
  Prisma CLI's config loader, which runs for migrations, not request handling. No migration and
  no setting changes.

## [2.5.3] - 2026-11-17

### Changed

- `env-schema` (the env catalog) names `--subject emberpath` in the command it lists for minting
  `HIVE_ROUTER_MEMORY_PROXY_TOKEN`, matching the README. Emberpath's HiveMem principal is
  `emberpath`; the setting keeps its Hive Router name. Data a `hive-router` principal owns in
  HiveMem moves with HiveMem 1.9.0's `rename-agent` before the token is re-issued.

## [2.5.2] - 2026-11-17

### Removed

- The static security-export credential, which expired on 2026-09-30.
  `GET /api/security/events` accepts only the `security-exporter` Oathweave client token: the
  `HIVE_ROUTER_SECURITY_EXPORT_TOKEN_HASH` check, its `Warning: 299` response header and the
  `method="static"` label of the exporter authorization metric are gone.
  `HIVE_ROUTER_SECURITY_EXPORT_STATIC_FALLBACK_ENABLED=true` is still refused at startup, now
  as a retired setting; any other value of it, and `HIVE_ROUTER_SECURITY_EXPORT_TOKEN_HASH`,
  are ignored, so existing env files keep working. Both entries are dropped from
  `.env.example`, the README and the legacy deploy script, which now deletes them from the env
  file it manages.

## [2.5.1] - 2026-11-15

### Changed

- `@hivemagnus/hive-common` 0.5.0 (from 0.1.0). It brings the shared kit's fixes since 0.1.0:
  stricter validation of verifier options at startup, the conformance vectors for native-issuer
  service tokens, and the error-envelope, request-ID and health fixes. Emberpath's own behaviour
  is unchanged.
- The admin verifier asks the shared verifier for the `roles` and `clientId` claims
  (`requireRoles`, `clientIdClaim: 'clientId'`) instead of checking them afterwards. A token
  without them is still refused as `invalid_claims`, now before the online session check, so
  it no longer costs a userinfo request.
- The metrics bearer comparison and the SHA-256 digests (request hashes, operation IDs and
  routing revisions) use the shared `/secrets` helpers. Results are byte for byte the same.

## [2.5.0] - 2026-11-13

### Security

- A stored provider credential is bound to the origin (scheme, host and port) of the provider's
  `baseUrl`. `PUT /api/providers/:id` used to keep the stored secret when `baseUrl` changed, so
  anyone allowed to edit providers could point a credential they had never seen at a server of
  their choice. An update that changes the origin must now send `authSecret` again and give
  every credential default header its real value (or leave it out); otherwise it is refused
  with `422` and code `provider_origin_change_requires_secret`, nothing is changed and the
  attempt is audited as `provider.update.denied` (also in the security export). Setting
  `authMode` to `NONE` with the new address discards the stored secret instead. The OAuth
  `CODEX` provider cannot be moved (`provider_origin_change_requires_reauthorization`):
  authorize it again or delete it. `POST /api/config/import` applies the same rule to providers
  that already exist and refuses the whole archive. A path change on the same origin still
  keeps the stored credentials. The check and the write are atomic: a provider that changes in
  between answers `409` with code `provider_changed_concurrently`.
- Provider requests no longer follow redirects. The HTTP client drops `Authorization` on a
  cross-origin redirect but forwarded `x-api-key`, custom auth headers, default headers and
  (for 307/308) the request body. A redirect is now a provider failure whose trace reason names
  the target server; health checks and model discovery report it the same way. No supported
  provider API redirects. The Codex sign-in and token requests refuse redirects too.
- Provider reads (`GET /api/providers`, the write answers, the Codex status) and
  `GET /api/config/export` no longer return default header values that may carry a credential.
  Headers known to be harmless (`anthropic-version`, `HTTP-Referer`, `X-Title`, `User-Agent`
  and similar) are shown; every other value is `[redacted]` and named in the new
  `redactedDefaultHeaders` field, next to the new `hasAuthSecret`. Sending `[redacted]` back
  keeps the stored value, so an edit round-trips; it is never stored itself
  (`400 provider_redacted_value_not_stored` when there is nothing stored to keep). A
  `user:password@` part of a stored `baseUrl` is left out of every read and export.

### Upgrade notes

- Scripts that `PUT` a provider with a new `baseUrl` host, port or scheme without `authSecret`
  are now refused with `422` when the provider has a stored secret. Send the secret in the same
  request. The same applies to default headers other than the harmless ones listed above: send
  their real values with the new address.
- Scripts that read `defaultHeaders` from `GET /api/providers` and write the object back keep
  working: `[redacted]` values are resolved to the stored ones. Scripts that read header
  *values* from the API or from an export now get `[redacted]`.
- Configuration archives no longer carry credential header values. Importing one into another
  installation leaves those headers out and lists them in `redactedHeadersNotImported`; enter
  them again there. Stored header text that is not a JSON object is exported as `null`.
- `baseUrl` with `user:password@` is rejected on create, update and import. It never worked
  (the HTTP client refuses such URLs); move the credential to the auth secret or a header.
- A provider behind a redirect (for example `http://` redirecting to `https://`, or a moved
  host) now fails until `baseUrl` is set to the final address. The trace and the provider's
  health error say where it redirects to.
- Error answers of the model administration API may carry a stable `code` next to `error`.

### Fixed

- A client that disconnects before a provider answers no longer counts as a provider failure.
  Three such disconnects used to open the circuit breaker of every candidate provider for 30
  seconds, because each aborted request was also retried against the remaining providers.
- Upstream responses abandoned during failover (a retryable status, or a stream that reported
  an error before its first token) are now cancelled, so their connections are released
  instead of being held until garbage collection. The `failover` metric names the provider
  that is actually tried next.
- Ollama streaming: an upstream error status is returned as is, so it can fail over, instead of
  becoming an empty `200` event stream. The trace is written when the stream ends, with the
  relayed text and first-byte time (it used to be finalized empty when the stream started).
  The stream is relayed with backpressure, an error Ollama reports mid-stream is passed on as
  an `error` event, and a client that leaves cancels the upstream request.
- Ollama providers send their configured credential and default headers on every call. The
  stored secret was never sent, and default headers only on native `/api/*` routes.
- Codex OAuth: concurrent requests share one token refresh. Rotating refresh tokens made the
  second concurrent refresh fail with `401`, which quarantined the token and overwrote the
  bundle the first refresh had just stored.
- Trace retention removes the stored request body, which is filed under the request ID and was
  left on disk when its trace expired. Body directories orphaned this way by earlier releases
  are removed once they are older than the retention window. Expired traces are deleted in
  batches, so a large backlog can no longer exceed SQLite's parameter limit.
- vLLM native routes (`/tokenize`, `/detokenize`, `/version`) stop the upstream request when
  the client disconnects, like every other route.
- Expired Codex device authorizations that were never polled are dropped.

### Changed

- Inference requests no longer run scrypt on the event loop, where it stalled every stream
  being relayed. Client API keys are verified on the thread pool, and the envelope key for
  provider secrets is derived once per process instead of once per provider per request.
- Dependency reports requested within five seconds share one provider health sweep, so polling
  the unauthenticated `/health/ready`, `/health/dependencies` or `/ready` endpoints cannot
  multiply calls to the providers.
- Provider `baseUrl` must be an `http:` or `https:` URL when a provider is created, updated or
  imported. Other schemes never worked and are now rejected with a validation error.

## [2.4.0] - 2026-11-13

### Added

- `POST /v1/decisions`: the OpenAI Decisions API (`questions[]` of `predicate`, `choice` and
  `score`, answered with `{model, answers[], usage}` in question order). It is routed like
  `/v1/chat/completions`, with client key scopes, aliases, routing rules, provider priority,
  failover, traces (`actorId`, `metadata-only`), quotas and usage. Backends: OpenAI
  `gpt-6-luna` (passed through), and Jev through TypeSafe (`OPENAI_GENERIC` tagged
  `jev-decisions`) or OpenRouter, translated both ways. A backend that cannot express a request
  feature (Jev: images, tool items, prompt caching, `safety_identifier`) is skipped for that
  request, and with none left the answer is `400 unsupported_decision_feature` naming it.
  `CODEX` and other chat-only kinds never serve decisions. `OPENAI` providers list
  `v1.decisions` in their default supported routes; `v1.decisions` is a new endpoint kind in the
  model-admin contract and the OpenAPI document.
- `EMBERPATH_DECISIONS_JEV_ENABLED` (default `false`): explicit opt-in that seeds the
  decisions-only `typesafe-jev` and `openrouter-jev` provider records from the shadow decision
  keys. Without it the shadow keys are never used for `/v1/decisions`. Shadow mode and its
  settings are unchanged.
- A built-in `decision` alias (to `jev-latest`, with `gpt-6-luna` as the alternative) and the
  rules `route-decision-alias` and `deny-decision-alias-chat`, seeded on fresh installs only.
  Existing installations add them with a routing revision; the README's Decisions API section
  has the exact patch.
- Decisions traces record question counts and types, the input shape, the backend and answer
  types, never the question text. Cost uses only the declared input price, since only input
  tokens are billed. Decisions usage counts toward the calling key's quota; shadow decision
  calls still do not.

### Changed

- Providers that do not list `v1.models` in their supported routes are healthy when their
  host answers without a server error, so decisions-only records do not show as down.

### Security

- Update `@hono/node-server` to 2.1.8 for GHSA-qv5m-9pm6-hqp3 and GHSA-jpvv-r467-5p4w.

## [2.3.0] - 2026-11-12

### Changed

- HiveXUI is the only UI for the Hive:Magnus product line. On the admin listener, `GET /` and
  every other non-API path that used to fall through to the bundled UI now answer a short page
  saying Emberpath is managed in HiveXUI (`200`, `Cache-Control: no-store`, a strict
  `Content-Security-Policy`, no scripts or external assets). Old bookmarks move to HiveXUI:
  set the new optional `HIVEXUI_URL` to have those paths answer `302` to exactly that URL
  instead. Emberpath refuses to start unless `HIVEXUI_URL` is unset, empty or an absolute
  `http(s)` URL without credentials or a fragment. API paths answer exactly as before.

### Removed

- The standalone web UI is retired: the `ui/dist` index fallback, the `/assets/*` static file
  route, the UI build leftovers in the `clean` script and TypeScript configs, the React and
  Vite development dependencies, and the Playwright tests of the old UI and their fixture
  stack. `npm run test:e2e` now checks the HiveXUI page and redirect against two built servers.

## [2.2.0] - 2026-11-12

### Added

- Traces record the agent they belong to in a new nullable `actorId`, copied at trace start from
  the authenticating client key's metadata (`actorId`, or `memoryAgentId` when the key has none)
  and only when it is a valid agent ID. Request headers and bodies are never used. Existing
  traces and unauthenticated requests keep `actorId: null`.
- `GET /api/traces` accepts optional `actorId`, `clientKeyId`, `since` (ISO 8601) and `limit`
  (default 50, maximum 200) filters with opaque `cursor` pagination. Passing any of them returns
  a newest-first `{data, nextCursor}` page; invalid values return the existing `400` validation
  error. Calls without them return the same latest-100 `{data}` list as before. The model admin
  contract adds `traceListQuerySchema`, `tracePageSchema` and the optional `actorId` trace field.
- Router data format `managed-format-2` adds the `Trace.actorId` column and
  `(actorId, createdAt)` and `(clientApiKeyId, createdAt)` indexes. It is additive and fast;
  apply it with `emberpath migrate` (or `HIVE_AUTO_MIGRATE=true`) when upgrading.

## [2.1.0] - 2026-11-12

### Changed

- Verify Oathweave admin tokens with the suite's shared verifier from `@hivemagnus/hive-common`,
  keeping Emberpath's rules: people only, exact `emberpath` audience, required `clientId` and
  `roles` claims, no clock-skew tolerance, an online session check on every request, and the
  existing `EMBERPATH_OATHWEAVE_IDENTITIES_JSON` link format. The shared Oathweave conformance
  vectors now run in the test suite. Error responses are unchanged.
- `/health/live` and `/health/ready` on both listeners return the suite-standard health body
  (`status`, `service`, `version`, `time`, named `checks`) with the same status codes as before.
  `/health`, `/ready` and `/health/dependencies` keep their existing report bodies.
- Every request runs in a request context, and log lines written while serving it carry its
  request ID. The admin listener accepts a safe inbound `x-request-id`, `x-hive-request-id` or
  `x-correlation-id` and W3C `traceparent`; the inference listener ignores them and always
  generates its own ID, so external clients cannot choose request IDs. Both still echo the ID
  as `x-request-id` and `x-hive-request-id`.

## [2.0.5] - 2026-11-11

- Refuse native deployments and service restarts on Node.js below the package security minimum before changing remote state.
- Require patched Node.js 24.22.3 or 26.13.1, and refresh build and runtime image pins for upstream TLS and HTTP/2 security fixes.
- Upgrade Hono to 4.13.18 to bound request-body memory independently of transfer chunk count (GHSA-39q9-qp46-w8xg).

## [2.0.4] - 2026-11-10

### Security

- Run containers on a pinned, maintained Node 26 runtime with patched system libraries.
- Replace the embedded SQLite driver with `@photostructure/sqlite` 3.3.1 (SQLite 3.54.1); retain existing databases, transaction ownership and recovery checks. Supported Linux x64 and arm64 installs include Node-API binaries and require no compiler or dependency install scripts.
- Keep Prisma query conversion and error handling in a licensed adapter for the patched SQLite driver; release failed transaction acquisitions without disturbing another transaction.

## 2.0.3 - 2026-11-09

- Client API keys accept the documented per-key trace privacy setting through the strict public
  creation and update contracts. Metadata-only keys omit request and response bodies; invalid
  privacy values and unknown metadata fields remain rejected.

## 2.0.2 - 2026-11-06

### Added

- A self-renewing HiveMem credential. With `EMBERPATH_HIVEMEM_CLIENT_ID` and
  `EMBERPATH_HIVEMEM_CLIENT_SECRET` set to an Oathweave machine client, Emberpath
  requests a short-lived client credentials token for the `hivemem` audience when it
  first needs one and fetches the next at 80% of its lifetime, while still serving the
  current one. The console Memory pages, memory agents in the actors list, and actor
  onboarding and rotation keep working without anyone re-issuing a token or restarting
  Emberpath. Concurrent requests share one fetch, an Oathweave outage is ridden out on
  the current token and retried with backoff, and a token HiveMem refuses is replaced
  and the call retried once. `EMBERPATH_HIVEMEM_SCOPE` and `EMBERPATH_HIVEMEM_TOKEN_URL`
  are optional.
- `check` reports which HiveMem credential is in use and warns a week before a static
  `HIVE_ROUTER_MEMORY_PROXY_TOKEN` expires.

### Fixed

- The page at `GET /` on the admin port names Emberpath and describes its admin API, with
  HiveXUI as the console in a suite. It no longer says "Hive Router Admin UI" or refers to a
  nonexistent `npm run build:ui`. The `name: 'Hive Router'` status field is unchanged.

### Changed

- `HIVE_ROUTER_MEMORY_PROXY_TOKEN` is a fallback when the service credential is
  configured: it is used only while no service token can be obtained, and never after
  its own expiry.

## 2.0.1 - 2026-11-05

### Security

- Remove npm, npx, corepack and yarn and the apt package tooling (apt,
  libapt-pkg6.0) from the runtime image; the service never invokes a package
  manager at runtime. This drops the bundled npm's brace-expansion 5.0.9
  (CVE-2026-102276, CVE-2026-102278) and undici 6.28.0 (CVE-2026-19534,
  CVE-2026-109383, CVE-2026-109869, CVE-2026-87018) and apt 2.6.1
  (CVE-2026-109518). dpkg and its package database remain so scanners can still
  inventory OS packages. The image has no HIGH or CRITICAL finding with an
  available fix (Trivy 0.70.0).
- HIGH and CRITICAL findings in Debian 12 base packages that have no fix yet:
  zlib1g CVE-2023-45853 (critical) and CVE-2026-76844; util-linux and its
  libraries CVE-2026-53613, CVE-2026-53615 and CVE-2026-78410; ncurses
  CVE-2025-69720; libsystemd0 and libudev1 CVE-2026-16742; gzip CVE-2026-41992;
  libacl1 CVE-2026-54369; perl-base CVE-2026-9538.

## 2.0.0 - 2026-11-05

- Publish native browser contracts and OpenAPI for routing policies, selection
  previews and revisions, quotas and client keys, telemetry, audit, runtime
  settings and Codex device authorization. Reuse the exact native request schemas,
  omit stored provider credentials from trace relations, and prevent caching of
  one-time credential responses.

- Round-trip native version-1 configuration archives and legacy bare envelopes
  through strict known metadata validation. Import configuration and audit
  atomically, preserve omitted credentials and provider state, and map source
  provider references by slug without copying foreign IDs.

- Publish product-owned browser-safe provider and alias contracts and generated
  OpenAPI operations. Export committed contract bytes with version, revision,
  checksum and attribution; omit credential storage from nested alias providers.

- Replace a provider's models within its atomic update, preserving all original
  rows and credentials when a save fails. Return a generic conflict for duplicate
  unique records without exposing stored values or database diagnostics.

- Store atomically issued native credential timestamps in the Prisma adapter format so verified enrollment keys authenticate and expire correctly.

- Decode bounded gzip, deflate and zstd inference requests before routing and
  accounting; preserve alias rewriting and streaming for native Responses clients.
  Reject unsupported, malformed and oversized expanded bodies before forwarding.

- Add product-owned idempotent native credential operations with atomic encrypted receipts, exact owner/policy binding, bounded recovery, unchanged credential deadlines and explicit containment. Oathweave coordinates identities through these authorized APIs while native model-key ownership remains in Emberpath.


- Disable external provider probes, update checks and trace/receipt retention
  during isolated restore rehearsals; report providers as unchecked and retain
  normal provider readiness checks outside rehearsal mode.
- Support explicit initial model-console IDs for fresh suite initialization;
  preserve existing identities and reject conflicting bindings before creation.

### Ecosystem extraction

Preserve existing provider credentials, route edits, alias bindings, model settings
and administrator display names during repeated startup; seed environment values
only initialize missing defaults.

Independent product snapshot, container build and direct Oathweave authorization with explicit product-account links. Existing machine protocols remain available. Suite lifecycle and migration acceptance remain pending.

Resource credentials cannot enter retained cross-product proxies, suite coordinators or legacy documentation routes. Permission-protected documentation returns only provider identity fields. Containers bind their service listener explicitly.
