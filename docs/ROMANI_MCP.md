# Romani Agent MCP (v1)

Status: **disabled by default**. No real WhatsApp send happens without an explicit browser confirmation.

The connector lets an assistant client (ChatGPT, Claude, …) read the documents of a
workspace, prepare a document from a file the operator uploads in the browser, read and
write the safe reminder settings, and prepare a WhatsApp message that a human confirms
before it is sent.

## Enable

Every variable below is required; a partial configuration stays disabled and fails closed.

- `ROMANI_MCP_ENABLED=true`
- `ROMANI_MCP_AUTH_MODE=local` — Romani is the authorization server for v1.
- `ROMANI_MCP_ISSUER=https://app.example/api/mcp/oauth` — use this deployment's own OAuth address.
- `ROMANI_MCP_RESOURCE=https://app.example/api/mcp` — the protected resource, also the
  audience of the access token.
- `ROMANI_MCP_ALLOWED_CLIENT_IDS=chatgpt,claude`
- `ROMANI_MCP_CLIENT_REDIRECT_URIS` — required in local mode. A JSON object mapping each allowed client ID to its exact callback URLs. Use the callback URLs supplied by each approved integration. Registration retries must match the configured URLs and leave existing registrations and revocations intact.
- `ROMANI_MCP_DCR_CLIENT_IDS` — optional, empty by default. The hosted profiles that may enroll themselves without a client id. Only `claude` and `chatgpt` are known profiles, and a listed id must be allowed and configured with exactly the callback of its profile, or the server refuses to start. While the list is empty, a registration without a client id is refused and the metadata does not advertise a registration endpoint.
- `ROMANI_PUBLIC_BASE_URL=https://app.example`
- `ROMANI_MCP_ACTION_SECRET=<random 32+ bytes>`

## The authorization server

In `local` mode Romani owns the authorization server. The resource of the deployment and
its issuer belong together: the authorization request and the token exchange both carry
the canonical resource, and every answer of the authorization endpoint names the issuer
in `iss`.

- `POST /api/mcp/oauth/register` — registers a client. A client that names its id is
  enrolled against the exact callback set of the deployment; a repeated request preserves
  the existing registration and its revocation. A client that names no id is only accepted
  when the deployment opted that profile in, and it receives the public id of the profile.
  The metadata a client submits is never stored.
- `GET /api/mcp/oauth/authorize` — the consent page. It needs a Romani session, and the
  redirect URI has to be **registered for that client**; the comparison is exact. The
  request has to name the response type `code`, the canonical resource, and a PKCE
  challenge of S256. A refusal travels to the registered callback with the issuer and the
  original state; an unproven destination fails locally.
- `POST /api/mcp/oauth/authorize/confirm` — the approval. It needs the session of the
  account, the proof of the page (a signed CSRF token that is bound to the account and to
  the session) and the origin of the site. It consumes the request.
- `POST /api/mcp/oauth/authorize/decline` — the refusal. It needs the same proof and
  consumes the request like the approval, so it cannot be answered a second time. No code
  is issued.
- `POST /api/mcp/oauth/token` — the token endpoint (authorization code + PKCE S256). The
  registration is checked again, the canonical resource is required, a requested scope
  that differs from the approved one is refused, a code is used once, and the identity
  link is created here. A refused request never claims the code.
- `GET /api/mcp/oauth/jwks` — the keys of this server. They live in the memory of the
  process, so a restart invalidates the tokens that were issued before it.
- `GET /.well-known/oauth-authorization-server/api/mcp/oauth` — the metadata of the
  server, at the path of the issuer. `GET /api/mcp/oauth/.well-known/oauth-authorization-server`
  stays as an alias.
- `GET /.well-known/oauth-protected-resource/api/mcp` — the metadata of the protected
  resource. `GET /api/mcp/.well-known/oauth-protected-resource` stays as an alias.

While the connector is disabled, every one of these paths answers `404` — a document that
does not exist never looks like the page of the application. The transport answers `405`
to a `GET`, because it is stateless and offers no stream of its own.

## The hosted profiles

Romani ships two profiles, keyed by the client id they own:

| Profile | Client id | Callback |
| --- | --- | --- |
| Claude | `claude` | `https://claude.ai/api/mcp/auth_callback` |
| ChatGPT | `chatgpt` | `https://chatgpt.com/connector_platform_oauth_redirect` |

A profile is only active when the deployment configures exactly its callback for its
client id. An id that is pointed somewhere else stays an ordinary static client and keeps
the generic label: an id is never reassigned to another integration. The label of a client
identifies the registered integration — it never asserts which model is on the other side.

External issuer mode stays disabled until it has an authenticated account-linking flow.
A new authorization replaces the previous grant for the same account and client.

## The tools

| Tool | Scope | Role |
| --- | --- | --- |
| `list_documents`, `get_document_fields` | `documents.read` | viewer |
| `create_category`, `prepare_document_upload`, `create_document` | `documents.write` | editor |
| `get_reminder_settings`, `get_email_settings` | `settings.read` | owner |
| `update_reminder_settings`, `update_email_settings`, `add_email_recipient` | `settings.write` | owner |
| `list_whatsapp_recipients` | `whatsapp.read` | owner |
| `add_whatsapp_recipient`, `update_whatsapp_recipient` | `whatsapp.write` | owner |
| `prepare_whatsapp_message` | `whatsapp.send.confirmation` | owner |
| `get_whatsapp_confirmation_status` | `whatsapp.read` | owner |

The settings are validated by the same rules as the settings screen of the application
(`server/services/settingsRules.ts`) and are written through the same coordinator, so a
write through the assistant can never leave a configuration behind that the application
would refuse. The schedule is a platform setting and the extraction selection needs a live
proof against a provider, so neither of them can be written from here.

## The browser upload

The assistant prepares an upload and returns the link of the browser upload. The upload
changes the workspace of an account, so it is performed:

- by the account that prepared the handoff, in that account's session,
- with the proof of the page (a signed CSRF token that is bound to the account and to the
  session, sent as a hidden field and as a cookie) and with the origin of the site,
- with a file whose content matches the prepared type, whose bytes are complete and whose
  size is not larger than the prepared one.

The connector rechecks upload authority before reading the file and under the storage
lock. It claims the file reference atomically while the handoff is unexpired, within
the same workspace, account and grant. A failed creation gives the reference back for
a corrected attempt within that window.

## The WhatsApp confirmation

`prepare_whatsapp_message` sends nothing. It stores the confirmation and returns the link
of the browser page. The message is only sent when the account confirms it there, and
everything that decides the send is checked again at that moment: the link, the account,
the role, the scope, the workspace sending switch and the recipient. The recipient
must still be enabled and have the same number.

The approval is claimed atomically before the provider is called, so the message is sent at
most once — also when two confirmations race. An approval that was interrupted by a restart
stays consumed and is reported as `unknown`; it is never sent again. A provider result that
is not a clear acceptance or rejection is recorded as `unknown` and never retried
automatically. Disabling WhatsApp or erasing the workspace's business data cancels
pending confirmations. The server clears expired message text during its periodic
cleanup, even when nobody reopens the confirmation page.

## The grant history

`GET /api/me/mcp-connections` belongs to the session of the application, not to the
bearer of the MCP endpoint. An owner and the legacy administrator see the grants of their
workspace; an editor and a viewer see only their own. The route reports the state of a
grant, the moment it was made, the moment it was revoked and the last use that the
**server recorded** for it.

The last recorded use is the latest successful tool call that belongs to the whole tuple
of the grant — workspace, account, issuer, subject and client id — and that lies inside
the lifetime of the grant. The moment the server last saw a token is not a use, a browser
handoff is not a use, and a call that failed is not a use either. A missing record means
unknown, never a guess.

The answer carries no subject, no raw id, no token and no name that a client supplied. The
page in the settings shows the same, in both languages, and never stores the history in
the browser. The labels of the clients come from the trusted profiles only.

## Safety boundaries

- No arbitrary URL fetch. Files move only through the Romani upload handoff.
- No native ChatGPT handoff/transfer path.
- Access tokens require a valid signature, issuer, audience and expiry. A token's
  scopes are limited by the active grant, the account role and the tool allowlist.
- Mutation tools re-check the live scope, role, workspace and link at execution time.
- The operator can revoke the links of the account at `POST /api/mcp/links/revoke`; the
  revocation takes effect at once.

## Endpoints

- `GET /.well-known/oauth-protected-resource/api/mcp` (alias: `GET /api/mcp/.well-known/oauth-protected-resource`)
- `GET /.well-known/oauth-authorization-server/api/mcp/oauth` (local mode, alias: `GET /api/mcp/oauth/.well-known/oauth-authorization-server`)
- `GET /api/mcp/oauth/jwks` (local mode)
- `POST /api/mcp/oauth/register` (local mode)
- `GET /api/mcp/oauth/authorize`, `POST /api/mcp/oauth/authorize/confirm`, `POST /api/mcp/oauth/authorize/decline` (local mode)
- `POST /api/mcp/oauth/token` (local mode)
- `GET/POST /api/mcp/upload-handoff/:id?token=…` (one-time browser upload)
- `POST /api/mcp` (MCP Streamable HTTP, bearer token)
- `GET/POST /api/mcp/confirm/:id?token=…` (browser WhatsApp confirmation)
- `GET/POST /api/mcp/links/revoke` (revocation of the links of the account)
- `GET /api/me/mcp-connections` (grant history of the session, never of a bearer token)

## Local verification

```bash
npm run test:mcp
npm run test:mcp:browser
npm run test:mcp:connections:browser
npm run typecheck
```

`npm run test:mcp` runs the whole suite of the connector over a real local HTTP server
with a synthetic issuer and a fake provider. It covers the discovery documents, the
constrained registration, the consent and its refusal, the exchange, the transport and the
grant history. `npm run test:mcp:browser` drives the confirmation page in a real browser.
`npm run test:mcp:connections:browser` builds the page and drives the connections page in a real
browser, in English and in Arabic, on a wide screen and on a phone.

## Host interoperability note

This v1 was validated with a local synthetic issuer and synthetic data only. Real
ChatGPT/Claude host interoperability (OAuth client registration details, connector UX and
host-specific MCP transport expectations) is **not proven** by this checkout and should be
verified in a controlled environment before it is enabled for a real workspace. The
callbacks of the hosted profiles are the ones the vendors document; the callback that the
management page of a host really shows has to be copied from that page and never guessed.
