# Direct browser authorization

The optional suite integration verifies RS256 credentials against explicit
`OATHWEAVE_ISSUER`, `OATHWEAVE_JWKS_URL` and `OATHWEAVE_USERINFO_URL` HTTPS
configuration. Configure all three together; the issuer is the browser issuer
selected in Oathweave, not an inferred native JWT issuer. TLS verification and
online session revocation are mandatory. Tokens have one exact product audience
and a maximum fifteen-minute lifetime, with no clock-skew tolerance. Tokens must
carry `clientId` and `roles` claims, and only people (not service accounts) are
accepted. Permissions are not inferred from roles. Verification uses the suite's
shared verifier in `@hivemagnus/hive-common`, and the shared Oathweave conformance
vectors run in the test suite. Native machine credentials and standalone
authentication remain available.

## Token audience

The admin API accepts one exact audience on Oathweave user tokens: `emberpath` by default.
`OATHWEAVE_AUDIENCE` changes it. A suite v4 Agent server sets the per-server form
`emberpath@<serverId>` (for example `emberpath@lab-agents-1`), so a token issued for another
server's Emberpath is refused. The value is `emberpath` or `emberpath@<serverId>`, where the server ID is lowercase letters,
digits and single dashes (at most 48 characters, starting with a letter, not ending in a dash).
Another product's audience, several audiences, spaces or a URL stop the start. Unset or blank keeps
`emberpath`, and nothing else changes. Security exporter tokens are checked against
`HIVE_ROUTER_IAM_AUDIENCE`, which is unchanged.

## Account links

`EMBERPATH_OATHWEAVE_IDENTITIES_JSON` is a protected JSON array of explicit account links:

```json
[{"issuer":"https://identity.example.com","subject":"example-subject","localId":"existing-product-identity"}]
```

`localId` means existing AdminUser ID; it may not be `system` or start with `service:`.
Link issuers must be HTTPS URLs. Standalone and Suite 3 require an account mapping. Linked Agent
servers accept verified Ops users with the exact installation claim and granted router permissions.
Existing mapped accounts retain their local audit identity.
Duplicate issuer/subject links, extra fields, and email-based mappings are rejected.
Do not put live links or credentials in Git. Prepare and review links independently
for each installation before applying configuration. No API request creates a
replacement identity to impersonate a legacy account.

The Hive suite controller configures this integration, and the links, for suite
installations. Before switching an existing standalone installation, rehearse a
restore and check permissions, native clients and browser workflows; a passing unit
suite alone is not enough.

Direct model-resource credentials cannot invoke the retained IAM, Memory or Hive
proxy/coordinator paths, even if an operator mistakenly grants broad permissions.
Use each owning product API. Suite lifecycle operations belong to Hive/Magnus.
Native compatibility paths remain available. HiveXUI is the only UI; Emberpath serves
no UI of its own.

## Step-up with an ID token

Credential, identity and policy changes need a sign-in from the last 15 minutes
(`EMBERPATH_RECENT_AUTH_SECONDS`, default `900`, 60-43200) and otherwise answer `403` with
`STEP_UP_REQUIRED`. They are the writes (every method but `GET`, `HEAD` and `OPTIONS`) under:

- `/api/client-keys`, `/api/hive/actors` and `/api/hive/upgrades`: issuing, rotating, changing or
  deleting a key or actor credential, acknowledging a credential receipt, and planning or
  applying an upgrade;
- the IAM proxy's `/api/iam/clients`, `/api/iam/roles` and `/api/iam/password-policy`: client
  secrets, roles and the password policy;
- the IAM proxy's `/api/iam/users`, `/api/iam/service-accounts`, `/api/iam/system-users`,
  `/api/iam/groups` and `/api/iam/enrollments`: creating, changing or deleting people, service
  accounts and system users, their roles, locks and password rotation, service-account key
  rotation, group members and roles, and agent enrollments.

Not gated, on purpose: revoking sessions or tokens (`/api/iam/sessions`, `/api/iam/tokens/revoke`)
only takes access away and must stay quick during an incident, and `POST
/api/iam/system-users/check` is the PAM shim's login check. Reads of all these paths (listing
keys, key usage, clients, roles, the password policy, people, service accounts, groups,
enrollments, actors, upgrade status) need only the read permission, never a step-up: none of
them returns secret material. A new key or client secret is shown once,
in the answer to the write that issued or rotated it (`Cache-Control: no-store`); lists and
details carry only the key prefix. For a bearer token the sign-in time is its `auth_time`. To
confirm a sign-in without a password:

1. Start a step-up. The answer holds a single-use `nonce` (valid for 10 minutes), when the
   re-authentication started, the window and the accepted clients:

   ```http
   POST /api/auth/step-up/challenge
   Authorization: Bearer <the caller's Emberpath access token>
   ```

   ```json
   {"nonce": "...", "startedAt": "...", "expiresIn": 600, "maxAgeSeconds": 300, "audiences": ["hivexui-emberpath"]}
   ```

2. Ask Oathweave for a fresh authorization with that nonce: `prompt=login` (or `max_age`), PKCE,
   for one of the `audiences` clients, and exchange the code.
3. Send the ID token:

   ```http
   POST /api/auth/step-up
   Authorization: Bearer <an Emberpath access token of the same Oathweave session>
   Content-Type: application/json

   {"idToken": "<ID token>"}
   ```

Emberpath checks it with HiveCommon's `createRecentAuthenticationVerifier`: RS256 against
`OATHWEAVE_JWKS_URL`, issuer `OATHWEAVE_ISSUER`, an audience in `EMBERPATH_STEP_UP_AUDIENCES`
(default `hivexui-emberpath`), a lifetime of at most 15 minutes, the `nonce` of a challenge this
user started (used up by the attempt), `sub` equal to the caller's Oathweave subject and `sid`
equal to the caller's Oathweave session, and `auth_time` at most
`EMBERPATH_STEP_UP_MAX_AGE_SECONDS` (default 300) old and not earlier than the challenge (30 s of
clock tolerance): a forced sign-in must be new. An access token is never accepted as an
ID token. The answer is `{"ok": true, "authTime": "...", "recentUntil": "..."}`; that session's
credential and policy changes then count from `authTime` for `EMBERPATH_RECENT_AUTH_SECONDS`
(15 minutes by default), until `recentUntil`. A refused proof is
`401` with `error` `REAUTH_REQUIRED`, `REAUTH_STALE` or `REAUTH_INVALID` and a `reason`; `503`
means Oathweave is not configured (`STEP_UP_UNAVAILABLE`) or its keys are unavailable
(`REAUTH_UNAVAILABLE`). Step-ups are kept in memory: after a restart, step up again. A session
signed in with the deprecated password sign-in can step up the same way when its account is
linked to the Oathweave identity (`EMBERPATH_OATHWEAVE_IDENTITIES_JSON`) or was signed in through
Oathweave.

## Identity administration through the console

The IAM proxy (`/api/iam/*`) and actor onboarding, rotation and disable (`/api/hive/actors`) call
Oathweave for the operator at the console. Oathweave decides what that call may do; Emberpath
does not tell it who the operator is in a way Oathweave would have to believe. Both paths are
open to admin sessions (the session cookie) only; a bearer token from HiveXUI's Oathweave browser
sign-in is refused there (`PRODUCT_API_REQUIRED`), because HiveXUI then talks to Oathweave
itself.

**The operator signed in through Oathweave** (`iam-oidc`, the deprecated password sign-in).
Emberpath keeps the Oathweave session that sign-in opened with its `hive-router` client, on the
server, for as long as the admin session lasts. For each call it presents that person's token to
Oathweave's token endpoint (OAuth 2.0 Token Exchange, RFC 8693: `subject_token` is the person's
refresh token, the client is `hive-router`, `audience=oathweave`) and receives a five-minute
token whose subject is the person and whose actor is `hive-router`. The call goes out with that
token. Oathweave authorizes it as that person, with the grants they hold at that moment, and its
audit trail names the person and `hive-router` as the actor.

- The person needs the Oathweave permission for each call (`iam:users:read` to list users, and
  so on), as if they called Oathweave directly. A `SUPER_ADMIN` has all of them.
- No token, no call. Emberpath never falls back to its own client token for such an operator.
  `403 STEP_UP_REQUIRED` with `reason: "IAM_SESSION_REQUIRED"` means Emberpath holds no usable
  Oathweave session for this admin session: sign in again (`POST /api/auth/reauthenticate`).
  That happens after Emberpath restarts (the session is kept in memory only), after the person's
  Oathweave session is ended in Oathweave, and when it has run out. `403
  IAM_OPERATOR_TOKEN_REFUSED` carries Oathweave's reason: `invalid_scope` when the person holds
  none of the identity permissions, `unauthorized_client` when Oathweave does not allow the
  exchange. `502` means Oathweave could not be reached.
- Changing the password policy needs a console sign-in from the last 15 minutes, which
  Oathweave reads from the session: re-authenticate with the password; an ID-token step-up does
  not renew that session.
- Oathweave needs the token-exchange policy for the `hive-router` client. Oathweave releases
  after 2.9.3 have it built in, with nothing to configure. In front of an older Oathweave the
  exchange is refused and identity administration through the console stays closed: upgrade
  Oathweave first.
- The token endpoint must be HTTPS (`HIVE_IAM_INTERNAL_URL`), as for the client token.

**The operator signed in with an OS account** (`os`). Oathweave does not know this person, so
Emberpath calls with its own `hive-router` client token and names the operator in
`x-hive-operator`. Oathweave records that name in its audit trail and takes no authority from
it: the call has the client's own permissions. Such an operator can read everything the proxy
offers, and create or change users, service accounts, groups and roles whose permissions the
client holds (Oathweave's seeded `IAM_ADMIN`, `OPERATOR`, `VIEWER` and `SERVICE` roles). They
cannot grant `SUPER_ADMIN` or a role with a permission outside the client's policy (another
product's permissions, `iam:system:sudo`, `iam:system:deploy`), cannot change, lock, reset,
delete or sign out an account that holds one, and cannot change sign-in or token-exchange
clients; Oathweave answers `403 PRIVILEGE_ESCALATION`. Onboarding an actor works with roles
inside the client's permissions and is refused with others. Do the rest as a `SUPER_ADMIN`
signed in to Oathweave.

Emberpath's own views (the actor inventory and the incident timeline) read users, service
accounts, system users and audit events with the client token, under Emberpath's permissions
(`hive:actors:read`); they change nothing.

## Turning the Oathweave bridge off

`EMBERPATH_IAM_BRIDGE` (default `legacy`) says whether Emberpath bridges into Oathweave's admin
API. `legacy` keeps everything in [identity administration through the
console](#identity-administration-through-the-console) as it is. A suite v4 Agent server sets
`off`, because it may call its Ops server only for Oathweave's public endpoints (sign-in, keys,
userinfo, token), its own Registry record and its host agent's Magnus link. With `off`:

- `/api/iam/*` answers `410 Gone` with
  `{"error": "IAM_BRIDGE_DISABLED", "message": ..., "docs": ...}` for every method. HiveXUI talks
  to Oathweave directly, so no UI needs the proxy.
- Actor onboarding and rotation (`POST /api/hive/actors`, `POST /api/hive/actors/{id}/rotate`),
  which create and rotate Oathweave service accounts, answer the same `410`. Agents on a v4 Agent
  server are created from Magnus (New Agent). Client keys are still managed under
  `/api/client-keys`.
- Actor disable (`POST /api/hive/actors/{id}/disable`) still contains the actor: it disables its
  router client key, deactivates its HiveMem agent and marks the enrollment contained. The
  Oathweave step is not sent; it is listed with `"skipped": "IAM_BRIDGE_DISABLED"`, and the
  answer says to deactivate the Oathweave identity on the Ops server (HiveXUI).
- The actor inventory and the incident timeline are served without Oathweave data, and the
  status page neither probes nor lists Oathweave.
- No operator token is exchanged and no password is relayed: `HIVE_ROUTER_AUTH_MODE=iam-oidc`
  stops the start, and so does a set `HIVE_ROUTER_IAM_CLIENT_SECRET`, because with the bridge
  off Emberpath holds no Oathweave admin client. Remove the secret, and in Oathweave disable the
  `hive-router` client.

Oathweave browser sign-in (bearer tokens from HiveXUI), step-up, the HiveMem service credential
and the security exporter only use Oathweave's public endpoints and keep working.

## Password sign-in is retired

In `iam-oidc` mode, `POST /api/auth/login` and `POST /api/auth/reauthenticate` took a person's
Oathweave username and password and relayed them to Oathweave. Emberpath no longer handles
Oathweave passwords: in that mode both are off by default and answer `410 Gone` with `{"error": "PASSWORD_RELAY_DISABLED", "stepUp": "/api/auth/step-up", "docs": ...}`.
Sign in through HiveXUI with Oathweave browser sign-in, and confirm sensitive actions with
[step-up](#step-up-with-an-id-token).

A standalone installation that has no Oathweave browser sign-in can keep the relay for now with
`EMBERPATH_PASSWORD_RELAY=true`. It is deprecated (`Deprecation` and `Sunset` headers on every
answer in `iam-oidc` mode) and is removed in the next major release.

OS mode (`HIVE_ROUTER_AUTH_MODE=os`, the standalone default) is not a relay: it checks the
operator's OS password locally through PAM, and its sign-in and re-authentication are unchanged.
