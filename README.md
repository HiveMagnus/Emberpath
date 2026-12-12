# Emberpath

Emberpath lets application teams route OpenAI-compatible requests across model providers and set usage limits.

![Model routing and providers in the Agent server console](https://hivemagnus.com/captures/models.webp)

**Try it on its own.** [Configure Oathweave, TLS and the environment file](#install), then start the gateway.

```sh
docker run -d --name emberpath --network oathweave \
  -p 127.0.0.1:4020:4020 -p 127.0.0.1:9443:9443 -v emberpath-data:/data \
  -v "$PWD/tls:/config/tls:ro" --env-file emberpath.env ghcr.io/hivemagnus/emberpath:2.15.0
```

**In Hive 4.** Emberpath runs on each Agent server. Oathweave on Ops handles browser sign-in.

[Hive:Magnus](https://hivemagnus.com/) · [Emberpath guide](https://hivemagnus.com/guides/emberpath.md)

## Gateway and administration

This project was extracted from Hive with its migration history and client protocols intact. `provenance.json` records the source revision and original file hashes.

It is a single Node.js process written in strict TypeScript (Hono, Prisma 7,
SQLite).

**The UI lives in HiveXUI.** Emberpath has no web UI of its own: the standalone UI is
retired, and [HiveXUI](https://github.com/HiveMagnus/HiveXUI) is the UI for the Hive:Magnus
product line. It signs in through Oathweave (see
[direct browser authorization](docs/OATHWEAVE.md)). The admin listener serves the
administration API; its old UI paths (`GET /` and any other non-API path) serve a short
page that points to HiveXUI, or redirect to `HIVEXUI_URL` when you set it. Running on its own,
Emberpath is managed through the admin API ([OpenAPI document](docs/openapi.json)) and the
`hive-router` command.

## Install

Emberpath 2.x ships only as a container image, `ghcr.io/hivemagnus/emberpath`, for
`linux/amd64` and `linux/arm64`. Each release is tagged with its exact version (for example
`2.15.0`; there is no `latest` tag), and its
[GitHub release](https://github.com/HiveMagnus/Emberpath/releases) records the image digest.

**With the Hive suite.** Emberpath is normally installed by `hive.sh`, the
[Hive suite controller](https://github.com/HiveMagnus/Hive#install-the-suite), on each Agent server
(in a Hive 3 suite, in both the `core` and `full` profiles). The controller pins the image by digest from a signed release
manifest and writes its configuration, secrets and Oathweave sign-in. The current signed
suite release names the Emberpath version it pins.

**Legacy npm packages.** `@hivemagnus/emberpath`, this source's package name, is not
published on npm. The npm package `@hivemagnus/hive-router` and the image
`ghcr.io/cheftaco/hive-router` are the legacy Hive Router 1.x line, which predates this
repository: `npm install` and `npx` resolve `@hivemagnus/hive-router` to 1.2.2, not to
Emberpath 2.x, and it still bundles the old UI on the admin listener. The
[Hive README](https://github.com/HiveMagnus/Hive#the-retired-npm-packages) describes that line.

### Run the image on its own

The image runs both listeners with TLS (`NODE_ENV=production`) and keeps its database and
traces in the `/data` volume (`/data/router`). It does not include PAM (`pamtester`), so
administrators sign in through Oathweave (`HIVE_ROUTER_AUTH_MODE=iam-oidc`). This example
joins the network of the
[Oathweave container example](https://github.com/HiveMagnus/Oathweave/blob/main/apps/iam-core/README.md#run-the-container-image)
and uses the `hive-router` client secret Oathweave generated on its first start.
Administrators sign in through HiveXUI with
[Oathweave browser sign-in](#oathweave-browser-sign-in); Emberpath's own password sign-in
answers `410 Gone` in this mode unless the deprecated `EMBERPATH_PASSWORD_RELAY=true` is set
(see [docs/OATHWEAVE.md](docs/OATHWEAVE.md#password-sign-in-is-retired)). Emberpath sends the
client secret (and, with the relay on, sign-in passwords) to Oathweave, so Oathweave must serve HTTPS here (see
its [TLS](https://github.com/HiveMagnus/Oathweave/blob/main/apps/iam-core/README.md#tls)
section) with a certificate for the name `oathweave`; plain HTTP is refused, also on a loopback
address. Put a certificate and key for the listeners in `tls/` as `server.crt` and
`server.key`, and the CA certificate that signed Oathweave's certificate as `tls/oathweave-ca.crt`,
all readable by the container's `node` user (uid 1000).

```bash
umask 077
cat > emberpath.env <<EOF
HIVE_AUTO_MIGRATE=true
HIVE_ROUTER_SECRET=$(openssl rand -hex 32)
HIVE_ROUTER_ADMIN_USERS=admin
HIVE_ROUTER_AUTH_MODE=iam-oidc
HIVE_IAM_INTERNAL_URL=https://oathweave:4200
HIVE_ROUTER_IAM_CA_CERT_PATH=/config/tls/oathweave-ca.crt
HIVE_ROUTER_IAM_CLIENT_SECRET=$(docker exec oathweave sed -n 's/^SEED_HIVE_ROUTER_CLIENT_SECRET=//p' /data/iam/initial-credentials.env)
API_HOST=0.0.0.0
ADMIN_HOST=0.0.0.0
TLS_CERT_PATH=/config/tls/server.crt
TLS_KEY_PATH=/config/tls/server.key
NODE_EXTRA_CA_CERTS=/config/tls/server.crt
# Optional: redirect old UI bookmarks on the admin listener to HiveXUI
# HIVEXUI_URL=https://hivexui.example.com/
EOF

docker run --rm --network oathweave -v emberpath-data:/data -v "$PWD/tls:/config/tls:ro" \
  --env-file emberpath.env ghcr.io/hivemagnus/emberpath:2.15.0 check
docker run -d --name emberpath --network oathweave \
  -p 127.0.0.1:4020:4020 -p 127.0.0.1:9443:9443 -v emberpath-data:/data \
  -v "$PWD/tls:/config/tls:ro" --env-file emberpath.env ghcr.io/hivemagnus/emberpath:2.15.0

# Once it reports healthy
curl --cacert tls/server.crt https://localhost:4020/health
```

`NODE_EXTRA_CA_CERTS` lets the image's health check, which verifies certificates, trust a
self-signed certificate; omit it for a certificate from a CA the image already trusts. The
image entry point is the CLI, so its commands (`check`, `migrate`, `create-key`,
`env-schema`) follow the image name. See [Container health probes](#container-health-probes)
for the health check settings. See [Configuration](#configuration) for public URLs,
HiveMem and everything else, and [Docker](#docker) for building the image yourself.

## Configure and run from source

These steps run Emberpath from a [source checkout](#run-from-a-source-checkout) with OS
(PAM) sign-in. Build it first with `npm install` and `npm run build`. The commands below
are written as `hive-router`, the command name the package keeps alongside `emberpath`; a
source build runs them as `node dist/src/index.js`.

**Requirements**

- Node.js 24 (`>=24.22.3`) or 26 (`>=26.13.1`). SQLite 3.54.1 is bundled through
  `@photostructure/sqlite`; supported Linux x64 and arm64 installs need no compiler.
- For admin sign-in, either Linux with `pamtester` installed
  (`HIVE_ROUTER_AUTH_MODE=os`, the default: operators use their OS password),
  or a running [Oathweave](https://github.com/HiveMagnus/Oathweave)
  (`HIVE_ROUTER_AUTH_MODE=iam-oidc`).

**1. Write an env file**

```bash
mkdir -p ~/.hive && chmod 700 ~/.hive
install -m 600 /dev/null ~/.hive/router.env
echo "HIVE_ROUTER_SECRET=$(openssl rand -hex 32)" >> ~/.hive/router.env
echo "HIVE_ROUTER_ADMIN_USERS=$USER" >> ~/.hive/router.env
```

That is the whole minimal configuration. By default the API listens on
`127.0.0.1:4020`, the admin API on `127.0.0.1:9443`, and the SQLite database and
traces go to `${HIVE_HOME:-~/.hive}/router` (created with mode `0700`).

**2. Check and start**

```bash
node dist/src/index.js check --env-file ~/.hive/router.env
node dist/src/index.js --env-file ~/.hive/router.env
```

The administration API is at `http://127.0.0.1:9443/api`. Sign in through HiveXUI with
Oathweave ([Oathweave browser sign-in](#oathweave-browser-sign-in)), or in OS mode with
`POST /api/auth/login` as one of `HIVE_ROUTER_ADMIN_USERS`.
The OpenAI-compatible API is at `http://127.0.0.1:4020/v1`; both listeners
answer `GET /health`.

**Native database runtime.** The package includes Node-API binaries for supported
platforms. `npm install --ignore-scripts` works without a database rebuild or binary
download. Startup verifies the embedded SQLite version before opening application storage.

**TLS.** Set `TLS_CERT_PATH` and `TLS_KEY_PATH` to a PEM certificate and key
to serve HTTPS on both listeners. TLS is required when `NODE_ENV=production`
(or `REQUIRE_TLS=true`). For a quick test certificate:

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj /CN=localhost \
  -keyout ~/.hive/router.key -out ~/.hive/router.crt
```

To expose Emberpath beyond this machine, also set `HOST=0.0.0.0` (or
`API_HOST`/`ADMIN_HOST`), `PUBLIC_API_URL` and `PUBLIC_ADMIN_URL`, for example
`https://hive.example.com:4020` and `https://hive.example.com:9443`.

**Commands**

| Command | Purpose |
|---|---|
| `hive-router [start]` | Start the API and admin listeners (default). |
| `hive-router check [--json]` | Validate configuration: env values, TLS files, writable data directory, `pamtester` or IAM, and reachability of IAM and HiveMem when configured. Starts nothing, writes nothing, exits `1` on problems. |
| `hive-router env-schema` | Print every install-time setting as JSON (name, required, secret, default, how to generate secrets), plus ports, health path and optional dependencies. |
| `hive-router create-key --name <name>` | Create a client API key (see [API keys from the command line](#api-keys-from-the-command-line)). |
| `hive-router migrate --plan [--json]` | Show pending database migrations without writing. |
| `hive-router migrate [--backup-dir DIR]` | Back up the database, then apply pending migrations. |
| `hive-router upgrade` / `rollback` | Delegate to the owner-run Hive launcher (see [Managed upgrades](#managed-upgrades)). |
| `--env-file <path>` | Load a dotenv file first. Variables already in the environment win. Without it, `.env` and `.env.apikeys` in the working directory are read. |
| `--help`, `--version` | Usage and version. |

A missing or invalid setting stops startup with one line that names the
variable and how to fix it.

**Connecting IAM and HiveMem.** Set `HIVE_ROUTER_AUTH_MODE=iam-oidc`,
`HIVE_IAM_INTERNAL_URL` and `HIVE_ROUTER_IAM_CLIENT_SECRET` (equal to IAM's
`SEED_HIVE_ROUTER_CLIENT_SECRET`) to sign in through IAM and enable the `/api/iam/*`
proxy. How the proxy is authorized depends on who is at the console: see
[Identity administration through the console](docs/OATHWEAVE.md#identity-administration-through-the-console). For the `/api/memory/*` proxy set `HIVEMEM_INTERNAL_URL` and a HiveMem credential.
The self-renewing one is an Oathweave machine client: set `EMBERPATH_HIVEMEM_CLIENT_ID` and
`EMBERPATH_HIVEMEM_CLIENT_SECRET`, give that client an Oathweave policy with audience `hivemem`
(`IAM_MACHINE_CLIENT_POLICIES` and `IAM_MACHINE_CLIENT_SECRETS`), and link it in HiveMem's
`HIVEMEM_OATHWEAVE_SERVICES_JSON`. Emberpath then fetches a short-lived token when it needs one
and fetches the next before it expires, so nothing has to be re-issued or restarted. Without it,
set `HIVE_ROUTER_MEMORY_PROXY_TOKEN` to a HiveMem admin token minted with
`hivemem-server issue-token --env-file hivemem.env --subject emberpath --role admin`
(valid for at most 30 days, so re-issue it and restart Emberpath before it
expires); with it, that token is only a fallback until its own expiry. Emberpath's HiveMem
principal is `emberpath`, both for that token and for the `localId` of the Oathweave link. An
installation from the Hive Router days whose memory data still belongs to `hive-router` moves
it with `hivemem-server rename-agent --from hive-router --to emberpath` (HiveMem 1.9.0 or
later; the Hive suite does this during the upgrade) and then re-issues the token and updates
the link. See
[Configuration](#configuration) for everything else.

## Features

- **OpenAI-compatible API**: `/v1/models`, `/v1/responses`,
  `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, audio
  transcription/translation, image generation, moderations and
  [decisions](#decisions-api) (OpenAI `gpt-6-luna` or Jev).
- **Many providers**: `OPENAI`, `CODEX`, `OPENAI_GENERIC`, `OPENROUTER`,
  `ANTHROPIC` (native translation of chat completions and responses, streamed or not,
  including tools and tool results), `OLLAMA` (including native `/api/*`
  passthrough), `LLAMACPP` and `VLLM` (including `/tokenize`, `/detokenize`,
  `/version`).
- **Routing**: model aliases, route rules, capability filtering, heuristic
  reranking or denial, priority/weight ranking, health checks and circuit
  breaking. An optional adaptive mode leans toward providers that have been
  faster and more reliable recently. Routing configuration is versioned and can
  be rolled back.
- **Safe failover**: streaming failures are classified as `pre-first-byte` or
  `mid-stream`. Emberpath fails over only before the first token and never
  splices two upstream streams together. Idempotent requests retry a provider
  after a jittered backoff that honours `Retry-After` and the caller's deadline,
  and every answer says whether Emberpath already retried it
  ([retries and execution traces](#retries-and-execution-traces)).
- **Client API keys and quotas**: OpenAI-style `sk-...` keys, stored only as
  hashes, with daily and monthly request and token caps (soft warnings, then
  hard `429`s), per-minute request and token limits, a cap on requests in flight,
  daily and monthly USD budgets, and model and provider allowlists
  ([key metadata](#api-keys-from-the-command-line)). A request that no provider answered (every candidate failed, or
  none was available) is not charged against the token caps.
- **Provider limits**: a provider's `timeoutMs` bounds the wait for the response
  headers and then each wait for the next piece of the body, so long streams run
  to the end while a stalled one is cut. Its `concurrency` limits running
  requests: a slot is held until the response body, stream included, has ended.
  The wait for a slot can be bounded in length and time, and a request turned
  away tries the next provider
  ([settings](#provider-queues-circuit-breaker-and-upstream-headers)).
- **Observability**: per-request traces (body capture is configurable) that
  link to the agent execution that made the call and list every provider attempt,
  Prometheus metrics, optional OpenTelemetry export, estimated usage when the
  provider does not report it, and an audit log of admin actions.
- **Cognitive signals (optional, per request)**: a request with `emberpath_telemetry`
  gets token log probability summaries (mean log probability, top-k entropy, lowest-margin
  tokens), answer stability across a bounded number of extra samples billed to the key, and
  reasoning tokens against the requested budget, each labelled `observed`, `inferred` or
  `self-reported` with the provider and model that produced it, in the response and on the
  trace (`emberpath-cognitive-signals/1`, see
  [docs/COGNITIVE_SIGNALS.md](docs/COGNITIVE_SIGNALS.md)). Requests without the field are
  unchanged.
- **Model discovery**: `POST /api/providers/:id/discover` pulls live model
  lists into the catalog and keeps any operator overrides.
- **Administration API**: providers and routing, traces, incidents, API keys,
  audit, and (when configured) IAM and Memory proxies, all behind PAM or IAM
  OIDC login. HiveXUI is its UI.
- **Shadow decision model (optional)**: classifies prompts with the TypeSafe
  Jev decision API (with OpenRouter as fallback) and records the result on the
  trace without changing routing.

## Architecture

```
clients ──► API plane (API_HOST:API_PORT) ──► providers (OpenAI, Anthropic, Ollama, llama.cpp, vLLM, ...)
                     │
                     └─ traces, metrics, quotas ─► SQLite (DATABASE_URL)

operators ─► Admin plane (ADMIN_HOST:ADMIN_PORT)
               ├─ other paths       HiveXUI page, or 302 to HIVEXUI_URL (the UI is HiveXUI)
               ├─ /api/*            admin API (session cookie + permission checks)
               ├─ /api/iam/*        proxied to Oathweave with a server-side token: one Oathweave issued for the
               │                    signed-in person (token exchange), or Emberpath's own client token (OS mode)
               ├─ /api/memory/*     proxied to HiveMem with a self-renewing Oathweave service token
               └─ /v1/*, /dashboard proxied to HiveMem (compatibility paths)
```

On first start the app creates its SQLite schema. You do not need to run
`prisma db push`. The bootstrap SQL in `src/storage/generated-sqlite-schema.ts`
is generated from `prisma/schema.prisma`. Run `npm run db:generate-bootstrap`
after you edit the schema; `npm test` fails if the generated file is stale.

The IAM request types in `src/contracts/ui-api.generated.ts` are generated from the
Oathweave OpenAPI snapshot in `contracts/oathweave.openapi.json`. Run
`npm run contracts:generate` after you update that snapshot; `npm run typecheck` fails if
the generated file is stale.

## Requirements (source checkout)

- Node.js 24 (`>=24.22.3`) or 26 (`>=26.13.1`) and npm
- For OS (PAM) login in production: `pamtester` on the host

## Run from a source checkout

The Prisma client is generated into `src/generated/prisma` (gitignored).
`npm run build` and `npm run typecheck` always regenerate it, and `dev`, `test`,
`cli` and the smoke scripts regenerate it when it is missing or older than
`prisma/schema.prisma` (`npm run db:generate` does it by hand). The build
compiles it into `dist/`, so the published package needs no Prisma CLI and
runs no install scripts of its own.

```bash
npm install
cp .env.example .env
# edit .env: at least HIVE_ROUTER_SECRET and HIVE_ROUTER_ADMIN_USERS
npm run build
npm run start
```

For development, run `npm run dev` (API and admin with reload).

`.env.example` binds the API plane to all interfaces on port `4020`
(`API_HOST=0.0.0.0`) and the admin API to `127.0.0.1:9443`, with public URLs
`https://localhost:4020` and `https://127.0.0.1:9443`. TLS is turned on when both `TLS_CERT_PATH` and
`TLS_KEY_PATH` point at existing files. In development, with no certificate,
the listeners use plain HTTP. Health endpoints on both listeners:
`/health`, `/health/live`, `/health/ready` and `/health/dependencies`.
`/health/live` and `/health/ready` use the suite-standard body; `/health/ready`
answers 503 when the database is down or every enabled provider is unhealthy.

Next steps:

1. Sign in: through HiveXUI with Oathweave, or in OS mode with `POST /api/auth/login` as a user
   listed in `HIVE_ROUTER_ADMIN_USERS`, keeping the session cookie it sets.
2. Add a provider with `POST /api/providers`, for example `LLAMACPP` at
   `http://127.0.0.1:8000` with auth `NONE`.
3. Create a client key with `hive-router create-key --name my-service`
   (see [API keys from the command line](#api-keys-from-the-command-line)).
4. Call the API:

   ```bash
   curl -k https://localhost:4020/v1/chat/completions \
     -H "Authorization: Bearer sk-..." -H "Content-Type: application/json" \
     -d '{"messages":[{"role":"user","content":"Hello"}]}'
   ```

Every route except the audio uploads takes one JSON object as its body. Emberpath reads it
before routing, so route rules, key allowlists and budgets see the same model and options the
provider will. A JSON body sent without a content type, or with the `text/plain` or
`application/x-www-form-urlencoded` that a bare `curl -d` sends, is accepted and forwarded as
`application/json`. Any other content type gets `415`; a body that is not one JSON object,
or that spells the `model` field in another letter case, gets `400`. Route rules match the
path of the route that served the request, whatever percent-encoding the client used.

## Configuration

Configuration comes from environment variables. With `--env-file <path>` the
process loads that file (existing environment variables win). Otherwise it
loads `.env` from its working directory, then `.env.apikeys` if it exists,
which overrides `.env`. Relative paths are resolved against the working
directory. Variables with no default are optional unless marked **required**.
`hive-router env-schema` prints the install-time subset as JSON.

### Listeners and URLs

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production`. Production requires TLS and rejects the insecure-TLS escape hatches. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `HOST` | `127.0.0.1` | Default bind address for both listeners. Set `0.0.0.0` (or a specific interface) to expose Emberpath. |
| `API_HOST` / `ADMIN_HOST` | `HOST` | Bind address for each listener. |
| `API_PORT` | `4020` | API plane port. |
| `ADMIN_PORT` | `9443` | Admin plane port. |
| `PUBLIC_API_URL` | `http(s)://localhost:API_PORT` | Externally visible API URL, used in docs and enrollment output. The default scheme is `https` when TLS is configured. |
| `PUBLIC_ADMIN_URL` | `http(s)://localhost:ADMIN_PORT` | Externally visible admin URL. Also the base of the default OIDC redirect URI. |
| `HIVE_UI_PUBLIC_URL` | `PUBLIC_ADMIN_URL` | Public UI URL reported in the Hive status response. |
| `HIVEXUI_URL` | | HiveXUI address. When set, the admin listener's old UI paths (`/` and any other non-API path) answer `302` to exactly this URL; unset, they serve a short page that points to HiveXUI. Must be an absolute `http(s)` URL without credentials or a fragment, or Emberpath refuses to start. API paths are unaffected. |
| `TLS_CERT_PATH` / `TLS_KEY_PATH` | | PEM certificate and key. Both are required when `NODE_ENV=production` or `REQUIRE_TLS=true`. |
| `REQUIRE_TLS` | `false` | Refuse to start without TLS, even outside production. |

### Storage and capture

| Variable | Default | Description |
|---|---|---|
| `HIVE_HOME` | `~/.hive` | Base directory for Hive state. |
| `DATA_DIR` | `$HIVE_HOME/router` | Data directory, created with mode `0700`. |
| `DATABASE_URL` | `file:$DATA_DIR/router.db` | SQLite database (`file:` URLs only). |
| `TRACE_DIR` | `$DATA_DIR/traces` | Trace body storage. |
| `DEFAULT_TRACE_RETENTION_DAYS` | `7` | Trace retention. |
| `CAPTURE_REQUEST_BODIES` / `CAPTURE_RESPONSE_BODIES` | `false` | Keep raw request and response bodies with traces. |
| `CAPTURE_BINARY_MEDIA` | `false` | Keep binary media in trace bodies. |
| `MAX_REQUEST_BODY_BYTES` | `67108864` | Largest API request body accepted. |
| `MAX_ADMIN_BODY_BYTES` | `2097152` | Largest admin and proxy body accepted. |
| `MAX_TRACE_BODY_BYTES` | `1048576` | Stored trace bodies are cut off at this size. |

### Client key checks and model listing

| Variable | Default | Description |
|---|---|---|
| `EMBERPATH_API_KEY_CACHE_TTL_MS` | `60000` | A client key that passed its scrypt check is matched by its SHA-256 digest for this long, so the slow check runs about once a minute per key instead of on every request. The key's row is still read on every request: disabling, deleting, expiring or rotating a key applies at once. `0` turns the cache off. |
| `EMBERPATH_KEY_CHECK_FAILURE_LIMIT` | `10` | Failed client key checks allowed in a minute for one key prefix (the first 8 characters) and client address. Past it, further keys with that prefix from that client get `429` with `retry-after`, without the slow scrypt check, until the minute is over. A key that has already passed its check in this process is always checked, so the real key keeps working; a correct key used for the first time from a throttled address waits out the minute. The client address follows `EMBERPATH_TRUSTED_PROXIES`, and IPv6 clients are grouped by /64. `0` turns the limit off. |
| `EMBERPATH_KEY_LAST_USED_INTERVAL_MS` | `60000` | A key's `lastUsedAt` is written at most this often (so it can be up to this much behind). `0` writes it on every request. |
| `EMBERPATH_MODELS_CACHE_TTL_MS` | `5000` | `GET /v1/models` keeps the live model list of each provider without stored models this long, and concurrent calls share one upstream request. A provider whose settings change is asked again at once. `0` asks on every call. |

### Response cache (optional)

| Variable | Default | Description |
|---|---|---|
| `EMBERPATH_RESPONSE_CACHE_TTL_MS` | `0` | Keep answers to deterministic, non-streaming requests this long and answer an identical request from memory. `0` (the default) turns the cache off. |
| `EMBERPATH_RESPONSE_CACHE_MAX_ENTRIES` | `1000` | Most answers kept; the least recently used goes first. |
| `EMBERPATH_RESPONSE_CACHE_MAX_BYTES` | `67108864` | Most memory the kept answers may use. |

Only chat completions, completions and Responses API requests with `temperature: 0` (and
one choice), and embeddings, are cached, never streams. The cache key is the client key,
the route, the routing trait and the SHA-256 of the exact request body (which names the
model), so one key never gets another key's answers. Only `200` JSON answers up to 1 MiB are
kept, in this process's memory. Answers carry `x-emberpath-cache: hit` or `miss`. A hit is
still authenticated, routed (allowlists and denials apply), counted as a request and traced
(with a `cache.hit` event and the source trace in `responseMeta.cache`), but it reaches no
provider, so it costs no tokens or spend. A request with `Cache-Control: no-cache` is always
sent upstream; `no-store` keeps it out of the cache.

### Admin authentication

| Variable | Default | Description |
|---|---|---|
| `HIVE_ROUTER_SECRET` | | **Required.** At least 32 characters. Signs admin sessions and encrypts stored provider secrets. Keep it stable: if you rotate it, sessions and stored provider credentials stop working. |
| `HIVE_ROUTER_ADMIN_USERS` | `admin` | Comma-separated allowlist of account names that may sign in. Set it explicitly. |
| `HIVE_ROUTER_AUTH_MODE` | `os` | `os`: verify the OS password through PAM (`pamtester`). `iam-oidc`: sign in through Oathweave by relaying the password (deprecated; needs `EMBERPATH_PASSWORD_RELAY=true`). |
| `EMBERPATH_PASSWORD_RELAY` | `false` | Deprecated, removed in the next major. In `iam-oidc` mode, `true` keeps relaying passwords to Oathweave through `POST /api/auth/login` and `POST /api/auth/reauthenticate`; off, both answer `410 Gone`. OS mode is not affected. See [docs/OATHWEAVE.md](docs/OATHWEAVE.md#password-sign-in-is-retired). |
| `EMBERPATH_STEP_UP_MAX_AGE_SECONDS` | `300` | How recent the `auth_time` of a step-up ID token must be (1-3600). |
| `EMBERPATH_RECENT_AUTH_SECONDS` | `900` | How long a sign-in or step-up counts as recent for credential and policy changes (60-43200). Reads never need one. |
| `EMBERPATH_STEP_UP_AUDIENCES` | `hivexui-emberpath` | Comma-separated Oathweave client IDs whose ID tokens `POST /api/auth/step-up` accepts. |
| `HIVE_ROUTER_OS_AUTH_COMMAND` | | Replaces `pamtester` with another command. Intended for tests and development. |
| `EMBERPATH_TRUSTED_PROXIES` | `loopback` | Proxies in front of Emberpath whose `X-Forwarded-For` names the client: a comma- or space-separated list of IP addresses, CIDR ranges, host names (resolved through DNS, such as a Compose service), the presets `loopback`, `private` (RFC 1918 and IPv6 unique-local) and `linklocal`, and `none`. The header is read from the right only when the socket peer is listed, skipping further listed hops, so an address a caller wrote itself is never used. The result keys the sign-in throttle and, on the API listener, the failed key check limit (`EMBERPATH_KEY_CHECK_FAILURE_LIMIT`), is stored on the admin session and is the single `X-Forwarded-For` address sent to Oathweave and HiveMem. Behind Hive's ingress, list the ingress. |
| `HIVE_ROUTER_CLI_TOKEN` | | Shared token required by `hive-router create-key` when set. |
| `SEED_CLIENT_API_KEY` | | Optional client key inserted on first start. It must be at least 32 characters (for example `openssl rand -hex 32`); a shorter value is not seeded and startup logs a warning. A key seeded earlier keeps working. |

### Oathweave (IAM) integration (optional)

These settings keep their Hive IAM names. For HiveXUI single sign-on see
[Oathweave browser sign-in](#oathweave-browser-sign-in).

| Variable | Default | Description |
|---|---|---|
| `EMBERPATH_IAM_BRIDGE` | `legacy` | `legacy`: Emberpath bridges into Oathweave's admin API as described below. `off`: no call to Oathweave's admin API at all; the `/api/iam/*` proxy, actor onboarding and actor rotation answer `410` `IAM_BRIDGE_DISABLED`, actor disable still contains the router key and HiveMem agent and reports the Oathweave step as skipped, the operator token exchange, password relay and status-page Oathweave probe are off, and `HIVE_ROUTER_AUTH_MODE=iam-oidc` or a set `HIVE_ROUTER_IAM_CLIENT_SECRET` stops the start. A suite v4 Agent server uses `off`. See [docs/OATHWEAVE.md](docs/OATHWEAVE.md#turning-the-oathweave-bridge-off). |
| `HIVE_IAM_INTERNAL_URL` | `http://127.0.0.1:4200` | IAM base URL as Emberpath reaches it. With `HIVE_ROUTER_IAM_CLIENT_SECRET` set it must be HTTPS (plain HTTP is refused, also on a loopback address); otherwise startup stops. Its `/api/v1/oauth/jwks` is the security exporter's key set unless `OATHWEAVE_JWKS_URL` is set. |
| `HIVE_IAM_PUBLIC_URL` | `PUBLIC_ADMIN_URL/iam` | IAM URL shown to users. |
| `HIVE_ROUTER_IAM_CLIENT_ID` | `hive-router` | OAuth client Emberpath uses. |
| `HIVE_ROUTER_IAM_CLIENT_SECRET` | | Secret for that client. Required when `HIVE_ROUTER_AUTH_MODE=iam-oidc`; also enables the `/api/iam/*` proxy. |
| `HIVE_ROUTER_IAM_REDIRECT_URI` | `PUBLIC_ADMIN_URL/api/auth/oidc/callback` | OIDC redirect URI. |
| `HIVE_ROUTER_IAM_SCOPES` | `openid profile email` | Scopes requested at sign-in. |
| `HIVE_ROUTER_IAM_PROXY_SCOPES` | IAM admin scopes | Permissions requested for the server-side proxy token, and the most a token exchanged for a console operator may carry. |
| `HIVE_ROUTER_IAM_ISSUER` | `hive-iam` | Deprecated: the issuer of security exporter tokens. A native name (Oathweave's `JWT_ISSUER`) stands for `OATHWEAVE_NATIVE_ISSUERS`, an https URL for `OATHWEAVE_ISSUER`; it is used only while that setting is unset, and Emberpath logs a deprecation warning at startup when it is set. |
| `HIVE_ROUTER_IAM_AUDIENCE` | `hive-router` | Audience required on security exporter tokens (exactly this one audience). |
| `HIVE_ROUTER_SECURITY_EXPORTER_CLIENT_ID` | `security-exporter` | Oathweave machine client accepted for the security event exporter (`GET /api/security/events`). Its client_credentials token must be signed by `OATHWEAVE_ISSUER` or a native issuer, carry `router:security-events:read`, live at most 15 minutes and carry no session. The key set must be HTTPS; otherwise the exporter answers `503`. |
| `HIVE_ROUTER_IAM_CA_CERT_PATH` | | CA certificate trusted for IAM HTTPS (OIDC, JWKS, proxy, and the client-credentials token requests for the IAM proxy and HiveMem). When set it is the only CA trusted there; otherwise the system store, including `NODE_EXTRA_CA_CERTS`, is used. |
| `HIVE_ROUTER_IAM_JWKS_REFRESH_MS` / `HIVE_ROUTER_IAM_JWKS_MAX_AGE_MS` | `300000` / `900000` | Security exporter JWKS refresh interval and the maximum age of cached keys. A failed refresh keeps the last keys only while they stay within the maximum age; then the exporter answers `503`. The maximum age may exceed the refresh interval by at most one day. |
| `HIVE_ROUTER_IAM_ALLOW_INSECURE_TLS` | `false` | Legacy option: keep false. Certificate verification cannot be disabled; configure the corresponding CA path for private certificates. |

### HiveMem integration (optional)

| Variable | Default | Description |
|---|---|---|
| `HIVEMEM_INTERNAL_URL` | `http://127.0.0.1:18790` | HiveMem base URL for the `/api/memory/*`, `/v1/*` and `/dashboard` proxies. While a HiveMem credential is configured (`HIVE_ROUTER_MEMORY_PROXY_TOKEN` or the Oathweave client below) it must be HTTPS, or plain HTTP on a loopback address: with `NODE_ENV=production` anything else stops startup, and otherwise logs a warning. |
| `HIVEMEM_PUBLIC_URL` | `PUBLIC_ADMIN_URL` | HiveMem URL shown to users and agents. |
| `HIVEMEM_CA_CERT_PATH` | | Certificate trusted for HiveMem HTTPS. |
| `EMBERPATH_HIVEMEM_CLIENT_ID` / `EMBERPATH_HIVEMEM_CLIENT_SECRET` | | Oathweave machine client for HiveMem. Emberpath fetches short-lived client credentials tokens (audience `hivemem`) and renews them in-process before they expire. Set both or neither. |
| `EMBERPATH_HIVEMEM_SCOPE` | `hivemem:admin:all` | Permissions requested for HiveMem service tokens. |
| `EMBERPATH_HIVEMEM_TOKEN_URL` | `HIVE_IAM_INTERNAL_URL/api/v1/oauth/token` | Oathweave token endpoint for the service credential. Must be HTTPS (plain HTTP is refused, also on a loopback address) when the client is set; otherwise startup stops. |
| `HIVE_ROUTER_MEMORY_PROXY_TOKEN` | | Server-side HiveMem admin token for `/api/memory/*`, minted with `hivemem-server issue-token --subject emberpath --role admin`. It is never sent to the browser. With the Oathweave client set, it is only a fallback and is never sent after its own expiry. |
| `HIVE_SKILLS_INTERNAL_URL` / `HIVE_SKILLS_PUBLIC_URL` | | Optional Hive Skills registry reported by the admin API. |
| `HIVE_STATUS_ALLOW_INSECURE_TLS` | `false` | Legacy option: keep false. Certificate verification cannot be disabled; configure the corresponding CA path for private certificates. |

### Oathweave browser sign-in

HiveXUI signs administrators in through Oathweave and calls the admin API with
browser-issuer tokens. The suite controller sets these; see
[direct browser authorization](docs/OATHWEAVE.md) for the rules.

| Variable | Default | Description |
|---|---|---|
| `OATHWEAVE_ISSUER` / `OATHWEAVE_JWKS_URL` / `OATHWEAVE_USERINFO_URL` | | Oathweave browser issuer and its HTTPS JWKS and userinfo endpoints. Set all three or none. The security exporter accepts `OATHWEAVE_ISSUER` and reads its keys from `OATHWEAVE_JWKS_URL` too. |
| `OATHWEAVE_AUDIENCE` | `emberpath` | The one audience accepted on these tokens. A suite v4 Agent server sets `emberpath@<serverId>`. Only `emberpath` or `emberpath@<serverId>`; anything else, including another product's audience, stops the start. Security exporter tokens keep `HIVE_ROUTER_IAM_AUDIENCE`. See [docs/OATHWEAVE.md](docs/OATHWEAVE.md#token-audience). |
| `OATHWEAVE_NATIVE_ISSUERS` | | Comma-separated native issuer names (Oathweave's `JWT_ISSUER`, such as `hive-iam`) accepted on security exporter tokens, which Oathweave signs with its native issuer. Unset, the legacy `HIVE_ROUTER_IAM_ISSUER` (default `hive-iam`) is used. |
| `EMBERPATH_OATHWEAVE_IDENTITIES_JSON` | | Explicit issuer/subject links to existing admin accounts. Unlinked subjects are denied. |
| `EMBERPATH_INITIAL_ADMIN_IDENTITIES_JSON` | | Fresh suite installs only: preallocated admin account IDs (see [Fresh suite initialization](#fresh-suite-initialization)). |

### Metrics, export and decision model

| Variable | Default | Description |
|---|---|---|
| `HIVE_ROUTER_METRICS_TOKEN` | | Bearer token for scraping `/metrics`. If unset, `/metrics` requires an admin session. |
| `PROMETHEUS_PREFIX` | `hive_router_` | Prefix for metric names. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | | OTLP endpoint for OpenTelemetry traces. |
| `OPENROUTER_API_KEY` | | Seeds an `OPENROUTER` provider on first start. |
| `HIVE_TYPESAFE_AI_KEY` / `HIVE_TYPESAFE_AI_MODEL` | / `jev-latest` | Direct TypeSafe credential and model for the shadow decision model. |
| `HIVE_ROUTER_OPENROUTER_KEY` | | OpenRouter credential for the decision model fallback. |
| `HIVE_ROUTER_DECISION_MODEL` | `~typesafe/jev-latest` | Decision model ID used on OpenRouter. |
| `HIVE_ROUTER_DECISION_MODE` | `shadow` | `shadow` records decisions on traces; `off` disables them. |
| `HIVE_ROUTER_DECISION_TIMEOUT_MS` | `10000` | Timeout for each decision provider call. |
| `EMBERPATH_DECISIONS_JEV_ENABLED` | `false` | Public Decisions API only: `true` seeds the `typesafe-jev` and `openrouter-jev` provider records from the two shadow keys above on startup. See [Decisions API](#decisions-api). |
| `EMBERPATH_REQUEST_DEADLINE_MS` | `300000` | Inference plane: no provider retry, backoff wait or failover starts later than this after a request arrives. An earlier `deadline_ms` in the caller's `x-hive-execution` wins. See [retries and execution traces](#retries-and-execution-traces). |

### Provider queues, circuit breaker and upstream headers

| Variable | Default | Description |
|---|---|---|
| `EMBERPATH_PROVIDER_QUEUE_MAX` | `512` | Most requests that may wait for one provider's `concurrency` slot; `0` means no limit. A request turned away tries the next candidate provider (or gets `503`) and does not count against the provider's circuit. |
| `EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS` | `3600000` | Longest wait for a provider slot (one hour by default); `0` means no limit. A request whose client disconnects always leaves the queue. |
| `EMBERPATH_KEY_MAX_IN_FLIGHT` | `64` | Requests one client key may have running at once, streams and requests waiting for a provider slot included, in this Emberpath process; one more answers `429` with `x-hive-quota-exceeded: maxInFlight`. A key's own `quota.maxInFlight` replaces it (`0` there lifts the limit for that key). `0` means no default limit. To keep one key from holding every slot of a provider, set it (or the key's own limit) below that provider's `concurrency`. |
| `EMBERPATH_CLIENT_STALL_TIMEOUT_MS` | `120000` | A relayed stream is cut, and its provider slot freed, when the client takes no data for this long. The timer runs only while data is waiting for the client, never while the provider is generating, so it does not limit how long a generation may take. `0` turns it off. |
| `EMBERPATH_STREAM_MAX_LIFETIME_MS` | `0` | Longest a relayed stream may run at all; `0` (the default) means no limit. Set it only if no legitimate generation runs longer: it also stops a client that reads a stream very slowly on purpose. |
| `EMBERPATH_CIRCUIT_FAILURE_THRESHOLD` | `3` | Failures within the window that open a provider's circuit. |
| `EMBERPATH_CIRCUIT_WINDOW_MS` | `60000` | Rolling window in which failures count; older ones are forgotten. |
| `EMBERPATH_CIRCUIT_OPEN_MS` | `30000` | How long an open circuit skips the provider. Then one trial request goes through: a success closes the circuit, a failure opens it again. |
| `EMBERPATH_UPSTREAM_RESPONSE_HEADERS` | `allowlist` | `allowlist` relays `content-type`, `content-disposition`, `content-language`, `cache-control`, `retry-after` and `retry-after-ms`, and renames the upstream `x-request-id` and `x-ratelimit-*` headers to `x-emberpath-upstream-request-id` and `x-emberpath-upstream-ratelimit-*`. `passthrough` relays every upstream header except hop-by-hop headers and cookies (the behaviour before this setting). Traces keep every upstream header, redacted. |
| `EMBERPATH_UPSTREAM_RESPONSE_HEADER_ALLOW` | | Comma-separated extra header names relayed as they are in `allowlist` mode. |
| `EMBERPATH_UPSTREAM_REQUEST_HEADERS` | `allowlist` | Which of a client's request headers a provider is given. `allowlist` forwards `accept`, `accept-language`, `cache-control`, `content-type`, `user-agent`, `idempotency-key`, `x-idempotency-key`, `traceparent`, `tracestate`, `x-request-id`, `x-client-request-id`, the provider option headers `openai-beta`, `openai-organization`, `openai-project`, `anthropic-version`, `anthropic-beta`, `http-referer` and `x-title`, the Codex session headers `session_id`, `conversation_id` and `originator`, and the SDKs' `x-stainless-*` headers. `passthrough` forwards every header except the ones that are never forwarded (the behaviour before this setting). Never forwarded in either mode: credentials (`authorization`, `cookie`, `x-api-key` and names containing `secret`, `token`, `credential`, `password` or `api-key`), hop-by-hop headers, `host`, forwarding headers such as `x-forwarded-for`, `x-hive-execution`, `x-hive-retry` and the routing trait. Traces keep every request header, redacted. |
| `EMBERPATH_UPSTREAM_REQUEST_HEADER_ALLOW` | | Comma-separated extra request header names forwarded in `allowlist` mode (never one of the headers that are never forwarded). |

## Admin access model

- **OS mode** (`HIVE_ROUTER_AUTH_MODE=os`): an allowlisted user signs in with
  their OS password, which is checked through PAM. Every OS-mode operator has
  full admin rights in Emberpath. Oathweave does not know these operators, so what
  they do through the IAM proxy and actor onboarding runs with the permissions of
  Emberpath's own `hive-router` client and no more: it cannot grant or change
  anything that needs `SUPER_ADMIN` or a permission that client does not hold
  ([details](docs/OATHWEAVE.md#identity-administration-through-the-console)).
- **IAM OIDC mode** (`HIVE_ROUTER_AUTH_MODE=iam-oidc`, deprecated, needs
  `EMBERPATH_PASSWORD_RELAY=true`): `POST /api/auth/login`
  passes the password to Oathweave, completes an authorization code + PKCE flow,
  then checks the username against `HIVE_ROUTER_ADMIN_USERS`. The Oathweave session of
  the password check is ended at once. The one opened with Emberpath's own client is
  kept in Emberpath's memory for the admin session (never in the cookie or the
  database) and ended on sign-out: Emberpath exchanges it for short-lived tokens that
  act for this person when they administer identity
  ([details](docs/OATHWEAVE.md#identity-administration-through-the-console)). An account with multi-factor
  authentication gets `401` with code `MFA_REQUIRED` and its `methods`; repeat the
  request with `mfaCode` set to the current authenticator or a recovery code
  (`/api/auth/reauthenticate` takes `mfaCode` too). Passkey-only accounts sign in
  through HiveXUI, which uses Oathweave's own browser sign-in
  ([Oathweave browser sign-in](#oathweave-browser-sign-in)). Emberpath sends the
  client's address to Oathweave as `X-Forwarded-For`; Oathweave applies its
  per-address sign-in limits to that address only when Emberpath's address is in
  Oathweave's `TRUSTED_PROXY_IPS`, otherwise every sign-in through Emberpath counts
  against Emberpath's own address. Behind a reverse proxy, list it in
  `EMBERPATH_TRUSTED_PROXIES` so the client, not the proxy, is throttled and forwarded.
  IAM `admin` and `super_admin` roles grant
  full access. Other users need a permission for each request, reads included:
  for example `router:providers:read` or `router:providers:write`,
  `iam:users:read`, `memory:read`. Any `:write` grant also covers the matching
  `:read`. Exporting the configuration requires `router:settings:write`. Requests
  through the IAM proxy (`/api/iam/*`) need IAM permissions only: for example
  `iam:groups:read` and `iam:groups:write` for groups, `iam:sa:read` and
  `iam:sa:write` for enrollments, and `iam:admin:read` or `iam:admin:write` for IAM
  routes without a permission of their own.
- Credential, identity and policy changes (writes under `/api/client-keys`,
  `/api/hive/actors`, `/api/hive/upgrades`, and the IAM proxy's `/api/iam/clients`,
  `/api/iam/roles`, `/api/iam/password-policy`, `/api/iam/users`,
  `/api/iam/service-accounts`, `/api/iam/system-users`, `/api/iam/groups` and
  `/api/iam/enrollments`) need a sign-in from the last 15 minutes
  (`EMBERPATH_RECENT_AUTH_SECONDS`); reading them does not. Confirm it
  with `POST /api/auth/step-up` and a fresh Oathweave ID token (HiveXUI does this for
  you); see [docs/OATHWEAVE.md](docs/OATHWEAVE.md#step-up-with-an-id-token). In OS
  mode, `POST /api/auth/reauthenticate` with the OS password still works. The `iam-oidc`
  password relay is retired and needs `EMBERPATH_PASSWORD_RELAY=true`.
- Repeated failed logins lock out that username from that client address, and
  one address that fails against many usernames is locked out too.
  Re-authentication is rate-limited in the same way.
- Browser credentials are never forwarded upstream. The IAM proxy swaps the
  admin session for a short-lived server-side token: for an operator signed in
  through Oathweave, one Oathweave issued for that person; for an OS-mode
  operator, Emberpath's client-credentials token. The HiveMem proxy
  passes on only HiveMem's own `hivemem_*` cookies, never Emberpath's session
  cookie.
- Configuration exports never include provider credentials: not the auth
  secret, and `[redacted]` in place of default header values that may carry
  one. When you import an export, providers that already exist keep their
  stored secret and header values; on a fresh installation those headers are
  left out and listed in the answer (`redactedHeadersNotImported`) so you can
  enter them again.
- Provider credentials stay with the server they were entered for. See
  [Editing a provider](#editing-a-provider).

### Editing a provider

`PUT /api/providers/:id` replaces a provider's settings. Leaving `authSecret`
out keeps the stored secret.

- **Reads hide credentials.** `GET /api/providers` returns `hasAuthSecret` and
  a masked `authSecretMasked`, never the secret. The mask shows at most a quarter
  of the secret (up to four characters at each end) and nothing of a secret
  shorter than 16 characters. Default headers are returned in
  clear only when they are known to be harmless (`anthropic-version`,
  `HTTP-Referer`, `X-Title`, `User-Agent` and similar). Every other value comes
  back as `[redacted]` and its name is listed in `redactedDefaultHeaders`. Send
  `[redacted]` back unchanged to keep the stored value; it is never stored
  itself, and using it for a header that has no stored value is refused
  (`400`, code `provider_redacted_value_not_stored`).
- **A stored credential is bound to its origin.** If an update changes the
  scheme, host or port of `baseUrl`, the same request must send `authSecret`
  again and give every credential header its real value (or leave the header
  out). Otherwise nothing is changed, the attempt is written to the audit log
  as `provider.update.denied`, and the answer is `422` with code
  `provider_origin_change_requires_secret`. This stops someone who may edit
  providers, but never saw the secret, from pointing it at a server of their
  choice. A path change on the same origin (`/v1` to `/api/v1`) keeps the
  stored credentials, because the same server already receives them.
- To move a provider to a server that needs no credential, set `authMode` to
  `NONE` in the same request: the stored secret is discarded.
- The `CODEX` provider is authorized through OpenAI sign-in, so there is no
  secret to send again. Moving it is refused with code
  `provider_origin_change_requires_reauthorization`; authorize Codex again
  (which restores its official address) or delete the provider.
- `POST /api/config/import` follows the same rule for providers that already
  exist (matched by slug). An archive that moves one to another origin must set
  `encryptedAuthSecret` (a new value, or `null` to discard the stored secret)
  and must not rely on stored credential headers; otherwise the whole import is
  refused and rolled back.
- `baseUrl` must not contain `user:password@`. Such URLs never reached a
  provider; use the auth secret or a default header.
- **Redirects are not followed.** If a provider answers with a redirect, the
  request fails with a reason that names the target server, and the next
  provider is tried. A custom auth header or `x-api-key` would otherwise follow
  the redirect to another server. Set `baseUrl` to the final address.

## API keys from the command line

```bash
hive-router create-key --name "my-service" --metadata '{"service":"my-api","env":"prod"}'
# from a source checkout:
npm run cli -- create-key --name "my-service"
```

It uses the same configuration (and `--env-file`) as the server and writes to
the same database.

Flags: `--disabled` creates the key disabled, `--json` prints machine-readable
output, and `--token <value>` supplies `HIVE_ROUTER_CLI_TOKEN` when that is set.
The plaintext key is printed once; only a hash is stored.

A key's metadata may list `scopes`: `models:read` for `GET` requests,
`inference:write` for the others, `*` for all. A key without a `scopes` list may do
everything except `POST /api/pull`, which makes an Ollama backend download a model
and needs an explicit `ollama:manage` (or `*`) scope.

A key's metadata may also carry limits and allowlists (all optional; a key without them
behaves as before):

```json
{
  "quota": {
    "dailyTokens": 2000000, "monthlyRequests": 100000,
    "requestsPerMinute": 120, "tokensPerMinute": 200000, "maxInFlight": 4,
    "dailyCostUsd": 5, "monthlyCostUsd": 100
  },
  "allowedModels": ["gpt-4o-mini", "llama3.*"],
  "allowedProviders": ["local-ollama"]
}
```

- `requestsPerMinute` and `tokensPerMinute` count the key's requests and tokens in any 60
  seconds (tokens as reserved, then as the provider reported them). Exceeding them answers
  `429` with `retry-after: 60`.
- `maxInFlight` caps the key's requests running at once, streams included, in this
  Emberpath process; one more answers `429` with `x-hive-quota-exceeded: maxInFlight`. A key
  without it gets `EMBERPATH_KEY_MAX_IN_FLIGHT` (64 by default); `0` lifts the limit for
  the key.
- `dailyCostUsd` and `monthlyCostUsd` (UTC) stop the key once its spend reaches the budget.
  Spend comes from the operator-declared provider prices (`inputCostPerMillionTokens` and
  `outputCostPerMillionTokens`) and is known only after a request ends, so requests already
  running can take the key a little past the budget. A request served by a provider with no
  declared price counts as nothing. When a provider generates an answer but reports no token
  usage, an estimate is charged instead (about four characters per token of the request body
  and of the generated text) and the ledger row is marked estimated. For such a key Emberpath
  adds `stream_options.include_usage` to streamed `/v1/chat/completions` and
  `/v1/completions` requests so the provider reports the real usage, and removes the extra
  usage chunk from the stream when the client did not ask for it. A provider that refuses
  the option (`400` or `422`) is asked again without it.
- `allowedModels` lists model or alias names, or prefixes ending in `*`. A request may use a
  model when the name it routes by, or the model that name resolves to, is listed; a request
  without a model is allowed only for reads. Other requests get `403`. With a routing trait
  (`x-hive-routing-trait` or `/v1/traits/<trait>/...`) the trait is the name the request
  routes by and the `model` in the body counts for nothing, so list the trait's alias (or
  the model it resolves to) for keys that use traits.
- `allowedProviders` lists provider slugs or IDs; only those are candidates for the key's
  requests, and a request that only other providers could serve gets `403`.
- `GET /v1/models` lists only the models and providers the key may use, and the Ollama
  listings `GET /api/tags` and `GET /api/ps` show a key with `allowedModels` only its models
  (a name tagged `:latest` also matches an entry without the tag).

## Testing

```bash
npm run typecheck
npm test                   # unit and integration tests (vitest)
npm run test:routing-contract
npm run build
npm run test:e2e           # Playwright checks of the HiveXUI page and redirect (builds and starts two local servers)
```

Live smoke tests against a running backend:

```bash
OLLAMA_BASE_URL=http://127.0.0.1:11434 npm run smoke:ollama
LLAMACPP_BASE_URL=http://127.0.0.1:8000 npm run smoke:llamacpp
npm run smoke:jev          # needs HIVE_TYPESAFE_AI_KEY and/or HIVE_ROUTER_OPENROUTER_KEY
```

## Deploy

### systemd over SSH

`scripts/deploy-hive-router.sh` builds Emberpath, uploads it over SSH, and
installs it as a systemd service with atomic releases. Code goes into
`<path>/releases/<id>`. Persistent state (database, `.env`, certificates) lives
in `<path>/shared`. The `<path>/current` link moves to the new release only
after it starts healthy. A failed start rolls back automatically, and the last
5 releases are kept.

```bash
DEPLOY_HOST=router.example.com DEPLOY_USER=deploy \
  HIVE_ROUTER_CERT_DOMAIN=router.example.com \
  bash scripts/deploy-hive-router.sh

bash scripts/deploy-hive-router.sh --dry-run              # build and package only
DEPLOY_HOST=... DEPLOY_USER=... bash scripts/deploy-hive-router.sh --rollback
```

| Variable | Default | Description |
|---|---|---|
| `DEPLOY_HOST` (or `HIVE_ROUTER_DEPLOY_HOST`) | | **Required.** SSH host to deploy to. |
| `DEPLOY_USER` (or `DEPLOY_USERNAME`) | | **Required.** SSH user; needs sudo on the target. |
| `DEPLOY_SSH_KEY` (or `HIVE_ROUTER_DEPLOY_SSH_KEY`) | | SSH private key. Without one, the script uses your SSH agent in batch mode. |
| `DEPLOY_SUDO_PASSWORD` | | Remote sudo password. Without it, the script runs `sudo -n`. |
| `DEPLOY_PASSWORD` + `DEPLOY_ALLOW_PASSWORD=true` | | Password SSH, for a one-time bootstrap only. Needs `sshpass`. |
| `HIVE_ROUTER_DEPLOY_PATH` | `/opt/hive-router` | Install root. |
| `HIVE_ROUTER_SERVICE_NAME` | `hive-router` | systemd unit name. |
| `HIVE_ROUTER_CERT_DOMAIN` | `DEPLOY_HOST` | Public FQDN the TLS certificate must match. |
| `HIVE_ROUTER_PUBLIC_ADMIN_URL` | `https://<cert domain>` | Public admin URL written to the remote `.env`. |
| `HIVE_ROUTER_ADMIN_PORT` | `443` | Admin listener port on the target. |
| `HIVE_ROUTER_USE_TAILSCALE_CERT` | `false` | If you use a private network such as Tailscale, set `true` to issue the certificate with `tailscale cert`. |

When `HIVE_ROUTER_USE_TAILSCALE_CERT` is not set, the script reuses a valid
certificate in `shared/certs`. If there is none, it copies HiveMem's
certificate from the same host, or else generates a self-signed one. To use
your own certificate, place it at `shared/certs/server.crt` and `server.key`
before you deploy.

The script keeps an existing remote `.env`; pass `--reset-env` to rewrite it.
It also reads `.env` from the repository root and from this directory, so you
can keep the deploy variables there. On the target it installs `pamtester` if
it is missing. If IAM or HiveMem is installed on the same host, the script
recovers `HIVE_ROUTER_IAM_CLIENT_SECRET` from `/opt/hive-iam/.env` and
`HIVE_ROUTER_MEMORY_PROXY_TOKEN` from `/opt/hivemem/.env`.

### Native deployment runtime checks

Source deployment checks the Node.js used by npm and `/usr/bin/node`, which the
installed systemd service uses, against the current package `engines.node` policy.
An unsupported runtime stops deployment before remote writes or service restarts.
Update the system interpreter as well as any shell-specific Node.js installation.

### Docker

Build the image from the repository root:

```bash
docker build -t emberpath:local .
```

Release images are published as `ghcr.io/hivemagnus/emberpath`; see
[Run the image on its own](#run-the-image-on-its-own). Images build from this source, use API
port 4020 and admin port 9443 by default, run as the unprivileged `node` user and persist state
under `/data/router`. The image includes neither a PAM helper nor operator accounts; use
`HIVE_ROUTER_AUTH_MODE=iam-oidc` or provide your own `HIVE_ROUTER_OS_AUTH_COMMAND`. Startup
migrations require verified backups.

`docker-compose.example.yml` is the Compose example from the legacy 1.x line: it builds or
pulls `ghcr.io/cheftaco/hive-router` and does not run Emberpath 2.x. Its `HIVEXUI_URL` line
shows where the setting goes; only Emberpath reads it.

### Container health probes

Container probes use a loopback `HIVE_HEALTH_URL`. Override its port/protocol for
the selected deployment. When the service certificate uses a DNS name, set
`HIVE_HEALTH_TLS_NAME` to that name and `NODE_EXTRA_CA_CERTS` to the approved CA
bundle when needed. Probes retain certificate verification. Runtime state belongs
in `/data`; mount only product-owned protected configuration in `/config`.

### Restore rehearsal

For isolated restore rehearsal, set `HIVE_REHEARSAL=true` on the candidate only.
This disables provider health probes, update checks and trace/credential-receipt
retention. Readiness checks the local database and reports external providers as
unchecked (`providers.checked=false`); it does not certify inference connectivity.
Normal operation defaults to `false` and retains provider readiness requirements.
Hive verifies external discovery, generation and streaming separately before enrollment.

### Production checklist

- Set `NODE_ENV=production`. Emberpath then refuses to start without
  `TLS_CERT_PATH` and `TLS_KEY_PATH`.
- Generate `HIVE_ROUTER_SECRET` randomly (`openssl rand -hex 32`) and keep it
  out of version control.
- Set `HIVE_ROUTER_ADMIN_USERS` to the exact operators.
- Expose only the listeners you need. Bind the admin plane to a private
  interface, or put it behind a VPN or an authenticating proxy.
- Set `HIVE_ROUTER_METRICS_TOKEN` if Prometheus scrapes `/metrics`.

## Retries and execution traces

**Retries.** A failed upstream attempt (a `5xx`, `408` or `429`, a network error, or a
stream error before the first token) is retried on the same provider only when the request
is safe to repeat: a `GET`/`HEAD`/`OPTIONS`, or a request with an `Idempotency-Key` (or the
legacy `X-Idempotency-Key`) header. A provider gets `maxRetries + 1` attempts. Between them
Emberpath waits a full-jitter exponential backoff (250 ms doubling to at most 2 s), or the
upstream's `Retry-After` when that is longer. When the upstream asks for more than 10 s, or
the wait would pass the request deadline, Emberpath moves to the next candidate provider
immediately instead. Requests without an idempotency key still fail over to the next
provider, as before. The deadline is the earlier of `EMBERPATH_REQUEST_DEADLINE_MS` after
arrival and the caller's execution `deadline_ms`; no retry or failover starts after it. A
client that disconnects, including during a backoff wait, stops every further attempt
without counting against the provider's circuit breaker. A stream whose bytes have reached
the client is never retried or spliced: it ends as `STREAM_FAILED` with `retrySafe: false`.

**Retry signal.** Every inference-plane answer carries `x-hive-retry`. It is `exhausted`
when Emberpath already retried or failed over (or the upstream itself answered `exhausted`)
and the answer is still a `5xx`, `429` or `408`; callers should not retry such an answer.
Otherwise it is `none`. Provider failure events on the trace record `attempt`, `status`,
`delayMs` (the backoff before the next try), `retryAfterMs` and whether Emberpath failed
over.

**Execution attribution.** Clients may send the suite execution context in
`x-hive-execution` (HiveCommon execution context v1), their own `x-request-id` and a W3C
`traceparent`. Emberpath records them on the trace (`executionRootRef`, `executionSelfRef`,
`executionParentRef`, `executionJson`, `clientRequestId`, `inboundTraceparent`). They are
attribution only: Emberpath still generates its own request ID, the trace's `actorId` still
comes from the client key, and nothing here affects routing, quotas or access. Invalid or
oversized values are ignored, never rejected. `x-hive-execution` and `x-hive-retry` are never
forwarded to upstream providers. When the context names an Ardent instance
whose profile is not the key's actor, the stored context gets `asserted_by: "client"`.

**Finding traces by execution.** `GET /api/traces` accepts `executionRoot` (exact root
reference), `executionTask` (a self-reference prefix; a `task` reference such as
`hx1:ardent:<instance>:task:<id>` also matches its attempts
`hx1:ardent:<instance>:attempt:<id>/...`) and `executionParent` (exact parent reference),
combinable with the other filters and paged as `{data, nextCursor}`. With any of them, each
trace also carries `execution` (the stored attribution) and `attempts[]`: every upstream
provider attempt in order, `{providerId, attempt, status?, delayMs?, retryAfterMs?,
failover, outcome}`. Responses without an execution filter keep their previous shape.

Both planes' `GET /health` list the service capabilities `emberpath.execution-trace.v1`
and `retry-signal.v1`.

## Decisions API

`POST /v1/decisions` speaks the
[OpenAI Decisions API](https://developers.openai.com/api/docs/guides/decisions)
wire format in and out: `model`, `questions[]` (`predicate`, `choice`, `score`)
and `input`, answered with `{model, answers[], usage}` in question order. It is
not streamed. It works like `/v1/chat/completions`: client key auth with the
`inference:write` scope, aliases, routing rules, provider priority, failover,
traces (with `actorId` and the `metadata-only` privacy mode), quotas and usage.

This is unrelated to the [shadow decision model](#shadow-decision-model) and
its `HIVE_ROUTER_DECISION_*` settings, which classify chat traffic for trace
observations and never answer clients.

### Backends

| Backend | Provider record | Model names | Wire format |
|---|---|---|---|
| OpenAI | `OPENAI` provider (serves `v1.decisions` by default) | `gpt-6-luna` | Passed through unchanged, except that an alias becomes `gpt-6-luna` |
| TypeSafe Jev | `OPENAI_GENERIC`, base URL `https://api.typesafe.ai/v1`, tag `jev-decisions`, `supportedRoutes: ["v1.decisions"]` | `jev-latest`, `jev-1.13.0`, ... | Translated to `/v1/systemone` |
| OpenRouter Jev | `OPENROUTER`, base URL `https://openrouter.ai/api/v1`, `supportedRoutes: ["v1.decisions"]` | `jev-latest` (sent as `~typesafe/jev-latest`), `~typesafe/...` | Translated to `/api/alpha/decisions` |

`CODEX`, Anthropic and local providers never serve decisions. An
`OPENAI_GENERIC` provider with `v1.decisions` and no `jev-decisions` tag is
treated as an OpenAI-wire-format server.

Jev answers `predicate` (sent as `noul`), `choice` and `score` questions. Text,
`input_json` data and user, developer, system and assistant messages are sent
as its `state`. Jev cannot take `input_image` parts, tool items
(`function_call`, `function_call_output`, `custom_tool_call`,
`custom_tool_call_output`), `prompt_cache_key`, `prompt_cache_options`,
`prompt_cache_breakpoint` or `safety_identifier`. When a request uses one of
these, Jev backends are skipped for that request (the trace records a
`provider.ineligible` event) and the next eligible backend serves it. With none
left Emberpath answers `400 unsupported_decision_feature` naming the feature.
Questions are never dropped. Unnamed questions get stable keys (`question_2`
for the second question) for Jev, and answers come back with the original
`name`.

### Choosing a backend

- `model: "decision"`: the built-in alias. Jev serves it first, and
  `gpt-6-luna` is the alternative when Jev fails or cannot express the request.
  Within each group, routing rules and provider priority decide the order (the
  seeded TypeSafe record ranks ahead of OpenRouter).
- `model: "jev-latest"` (or a pinned Jev version): Jev backends only.
- `model: "gpt-6-luna"`: OpenAI only.

Fresh installs seed the `decision` alias (to `jev-latest`) with the rules
`route-decision-alias`, which limits it to `OPENAI_GENERIC`, `OPENROUTER` and
`OPENAI` providers on `/v1/decisions`, and `deny-decision-alias-chat`, which
refuses the alias on the chat endpoints. Existing installations manage aliases
as routing revisions, so an admin adds them there (see below). They are never
re-created on restart.

### Enabling Jev

Shadow mode keeps its keys to itself. To serve `/v1/decisions` with the same
TypeSafe and OpenRouter keys, opt in explicitly:

```bash
EMBERPATH_DECISIONS_JEV_ENABLED=true   # with HIVE_TYPESAFE_AI_KEY and/or HIVE_ROUTER_OPENROUTER_KEY
```

On the next start Emberpath creates the `typesafe-jev` (priority 90) and
`openrouter-jev` (priority 95) provider records from those keys. They serve
only `v1.decisions`, so chat traffic never reaches them. They are ordinary
provider records from then on: they are never overwritten, a rotated shadow
key is not copied into them, and setting the flag back to `false` does not
remove them. Disable or delete them in the provider admin to stop serving Jev.
Alternatively, skip the flag and create the same records yourself with
separate keys. Shadow mode is unchanged either way.

Shadow decision calls never count toward client quotas. `/v1/decisions` calls
count toward the calling key's quota like any other request: the reservation
is the request size plus 64 tokens per question, settled to the reported
`total_tokens`. Cost uses only the provider's declared
`inputCostPerMillionTokens`, because only input tokens are billed.

### Adding the alias to an existing installation

Append the alias and both rules in one routing revision through the admin API
(`router:routing:write`), which HiveXUI's routing pages also use:

```bash
ADMIN=https://emberpath-admin.example.com
AUTH="Authorization: Bearer $EMBERPATH_ADMIN_TOKEN"
curl -fsS -H "$AUTH" "$ADMIN/api/routing/revisions" | jq '{
  baseRevision: .revision,
  patch: {
    aliases: (.config.aliases + [{alias: "decision", upstreamModel: "jev-latest", enabled: true,
      description: "Decisions API (POST /v1/decisions): Jev through TypeSafe or OpenRouter, with OpenAI gpt-6-luna as the alternative."}]),
    rules: (.config.rules + [
      {name: "route-decision-alias", kind: "MODEL_ALIAS", priority: 50, enabled: true,
       matchJson: {models: ["decision"], endpointKinds: ["v1.decisions"]},
       actionJson: {providerKinds: ["OPENAI_GENERIC", "OPENROUTER", "OPENAI"]}},
      {name: "deny-decision-alias-chat", kind: "MODEL_ALIAS", priority: 51, enabled: true,
       matchJson: {models: ["decision"], endpointKinds: ["v1.chat.completions", "v1.responses", "v1.completions"]},
       actionJson: {deny: true, denyReason: "The decision alias serves POST /v1/decisions only"}}
    ])
  }
}' > decision-revision.json
curl -fsS -H "$AUTH" -H 'content-type: application/json' \
  -X POST "$ADMIN/api/routing/revisions" --data @decision-revision.json
```

A `409` means routing changed in the meantime; fetch and apply again.

### Examples

```bash
EMBERPATH=https://emberpath.example.com
curl -sS "$EMBERPATH/v1/decisions" \
  -H "Authorization: Bearer $EMBERPATH_API_KEY" -H 'content-type: application/json' \
  -d '{
    "model": "decision",
    "input": "I was charged twice for my subscription this month.",
    "questions": [
      {"type": "predicate", "name": "is_billing", "instructions": "Is this message about billing?"},
      {"type": "choice", "name": "team", "instructions": "Which team should handle it?",
       "choices": [{"value": "billing", "description": "Payments and invoices"}, {"value": "support"}]},
      {"type": "score", "name": "urgency", "instructions": "How urgent is it?",
       "levels": [{"label": "low"}, {"label": "medium"}, {"label": "high"}]}
    ]
  }'
```

```json
{
  "model": "jev-1.13.0",
  "answers": [
    {"type": "predicate", "name": "is_billing", "probability": 0.97},
    {"type": "choice", "name": "team", "choice": "billing", "confidence": 0.93,
     "probabilities": [{"value": "billing", "probability": 0.93}, {"value": "support", "probability": 0.07}]},
    {"type": "score", "name": "urgency", "score": 1.1, "confidence": 0.62,
     "probabilities": [{"value": 0, "label": "low", "probability": 0.14}, {"value": 1, "label": "medium", "probability": 0.62}, {"value": 2, "label": "high", "probability": 0.24}]}
  ],
  "usage": {"input_tokens": 182, "input_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 0},
            "output_tokens": 11, "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 193}
}
```

Send `"model": "gpt-6-luna"` to use OpenAI, for example with images or prompt
caching:

```bash
curl -sS "$EMBERPATH/v1/decisions" \
  -H "Authorization: Bearer $EMBERPATH_API_KEY" -H 'content-type: application/json' \
  -d '{
    "model": "gpt-6-luna",
    "prompt_cache_key": "support-triage",
    "input": [{"role": "user", "content": [
      {"type": "input_text", "text": "Is this receipt itemized?"},
      {"type": "input_image", "image_url": "https://images.example.com/receipt.png", "detail": "auto"}]}],
    "questions": [{"type": "predicate", "name": "itemized", "instructions": "Is the receipt itemized?"}]
  }'
```

Traces record the question count and types, the input shape and the backend
and answer types (`requestMeta.decisionsApi`, `responseMeta.decisionsApi`),
never the question text. Bodies are stored only when body capture is on and
the key does not use `tracePrivacy: "metadata-only"`. OpenAI error bodies are
passed through unchanged; Jev errors arrive as an OpenAI-style `error` object
with the upstream body under `error.details`.

## Shadow decision model

Jev is a **decision model**, not a chat model. Do not configure it as an
upstream chat alias. When `HIVE_TYPESAFE_AI_KEY` or `HIVE_ROUTER_OPENROUTER_KEY`
is set and `HIVE_ROUTER_DECISION_MODE=shadow`, Emberpath sends the prompt
fields of each text chat, completion and Responses request to TypeSafe
(`https://api.typesafe.ai/v1/systemone`). If that call fails, it tries the
OpenRouter decisions API once. The result goes into a `jev-decision` trace
observation: a profile (`standard`, `coding`, `hard`, `internet_data`,
`dangerous`) plus injection and NSFW probabilities.

Shadow mode never rewrites, reroutes or blocks requests. Multimodal requests
and inputs larger than 24,000 bytes are skipped. So are the requests of a client
key that has an `allowedProviders` list or `tracePrivacy: "metadata-only"`: such
a key's prompts go only to the providers it is allowed, and the trace records
the observation as skipped with reason `key_restricted`. Errors and timeouts are
recorded as unavailable, never as safe. Shadow calls add latency and provider
cost, and that cost does not count toward client quotas.

Offline and live evaluation tools:

```bash
npm run test:routing-contract                 # offline routing contract checks
npm run baseline:routing -- replay            # verify the recorded Jev baseline offline
npm run eval:decisions                        # live evaluation against synthetic fixtures
EVAL_PROVIDER=llamacpp LLAMACPP_BASE_URL=http://127.0.0.1:8000/v1 npm run eval:decisions
EVAL_PROVIDER=typesafe EVAL_LIMIT=3 npm run eval:decisions
```

The evaluation reads credentials from the repository-root `.env` (override with
`HIVE_ROUTER_EVAL_ENV_FILE`). It uses only the synthetic fixtures under
`tests/fixtures/` and writes results to `output/`. Useful knobs:
`EVAL_FIXTURES`, `EVAL_OUTPUT`, `EVAL_LIMIT`, `EVAL_REPEATS` (1–5),
`EVAL_TIMEOUT_MS`, `EVAL_MAX_TOKENS`, `LLAMACPP_MODEL`, `LLAMACPP_API_KEY` and
`LLAMACPP_THINKING=low`. See
[the routing contract](docs/ROUTING_CONTRACT.md) and
[the TypeSafe direct API notes](docs/TYPESAFE_DIRECT_API.md).

## Repository layout

| Path | Contents |
|---|---|
| `src/api` | API-plane routes, proxy execution, streaming failover |
| `src/admin` | Admin API, permission checks, IAM/HiveMem proxies, HiveXUI page and redirect |
| `src/providers` | Provider adapters, discovery, runtime and capability parsing |
| `src/routing` | Aliases, rules, heuristics, adaptive ranking, decision model |
| `src/security` | Admin sessions, PAM/OIDC auth, API keys, quotas, crypto |
| `src/storage` | Prisma client, SQLite bootstrap, trace bodies, audit |
| `src/telemetry` | Logging, metrics, tracing, retention |
| `src/decisions-api` | Public `POST /v1/decisions` translation and backends |
| `src/contracts` | Browser-safe Zod contracts and the generated IAM request types |
| `src/config` | Environment schema (`env.ts`), defaults and env-file loading |
| `src/main.ts` | CLI entry point and usage text |
| `prisma` | Prisma schema |
| `contracts` | Oathweave OpenAPI snapshot used for code generation |
| `docs` | [Oathweave sign-in](docs/OATHWEAVE.md), [routing contract](docs/ROUTING_CONTRACT.md), [TypeSafe notes](docs/TYPESAFE_DIRECT_API.md), `openapi.json` |
| `scripts` | Deploy, smoke, evaluation, code-generation and privacy scripts |
| `tests` | Vitest suites, Playwright HiveXUI page/redirect checks (`tests/e2e`) and fixtures |
| `tooling/release` | Vendored release and migration runtime |

## Managed upgrades

A Hive suite installation upgrades Emberpath with the suite controller (`./hive.sh upgrade`; see
the [Hive README](https://github.com/HiveMagnus/Hive#upgrading)). The rest of this paragraph is for
installations enrolled with the retired npm `hive` launcher: use `hive upgrade --dry-run`, then
`hive upgrade` for the enrolled release bundle. This server's
`upgrade` and `rollback` commands delegate to the same owner-run launcher. `migrate --plan --json`
is read-only; migration requires a verified backup. Set `HIVE_AUTO_MIGRATE=true` explicitly for
startup migrations outside a managed install. Slow or one-way automatic migrations are refused.
`check --json` reports configuration without initializing state. No upgrade rotates signing keys
or reseeds existing accounts. See [UPGRADING.md](https://github.com/HiveMagnus/Hive/blob/v1.2.2/UPGRADING.md)
for adoption, compatibility, recovery, update notices and container controls.

## Browser administration contracts

`src/contracts/model-admin.ts` is the browser-safe Zod contract for provider and
alias administration, route rules and heuristics, objective configuration,
selection previews and revision recovery, inference tests, client keys and quota
usage, telemetry and traces, audit, runtime settings, API documentation and Codex
device authorization. Native request handlers reuse these exact schemas; owned
OpenAPI response schemas distinguish newly created keys from full rotation
records. Creation and rotation reveal an API key once and prohibit caching; list
and trace relations never expose key hashes or stored provider credentials.
Opaque stored JSON fields remain strings, preserving historical data semantics.

The provider and model-alias administration operations are described in the owned
OpenAPI document, including strict write schemas, distinct sanitized read records,
permissions, discovery and conflict responses. Detailed discovery result coverage
is explicitly pending.

After reviewing and committing a contract release, run
`npm run contracts:browser -- --output NEW_DIRECTORY`. The export reads the exact
committed source and package version with Git replacement objects disabled. It
contains the browser-safe source, Apache license, source notice and a provenance
manifest with the product version, source revision and SHA-256. It never exports
working-tree edits, private configuration or backend imports, and refuses to
replace an existing directory. Browser applications vendor a reviewed release
export and verify its checksum; they do not import sibling backend source.

`npm run check:openapi` checks the generated operation and schema snapshot.

## Configuration export and import

Configuration downloads retain the published version-1 envelope, source IDs and
read timestamps. Import accepts that exact archive and the legacy `{data: ...}`
envelope. Only known metadata is accepted and stripped; unknown fields, malformed
encoded JSON and unresolved provider references fail. Providers reconcile by slug,
then exported source IDs map aliases and current routing-rule provider references
to the destination IDs. Omitted credentials, models and optional provider settings
stay intact on existing providers. A fresh destination needs its own separately
configured credentials; exported files never include encrypted provider secrets.
Configuration writes and the import audit commit in one transaction, including
rollback on a late database failure. Health observations and persistence IDs are
never assigned from an archive. Historical runtime-setting JSON remains byte
stable; historical revision records retain their original source references and
require review before applying them in another installation. This configuration
workflow does not replace a verified database/key backup or installation restore.

## Fresh suite initialization

New suite deployments may preallocate administrator account IDs with
`EMBERPATH_INITIAL_ADMIN_IDENTITIES_JSON`, for example
`[{"username":"admin","localId":"synthetic-new-model-admin"}]`.
Each username must be in the configured administrator allowlist. Startup creates
only missing accounts and preserves all existing IDs, display names and
credentials. Conflicting bindings fail instead of merging accounts. Existing
installations use explicit reviewed Oathweave issuer/subject account links.

## Community

Ask usage questions and share examples in [Hive Discussions](https://github.com/HiveMagnus/Hive/discussions).
For a reproducible bug, [open an issue in Emberpath](https://github.com/HiveMagnus/Emberpath/issues/new/choose).
