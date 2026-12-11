# Romani Agent MCP (v1)

Status: **disabled by default**. No real WhatsApp send happens without an explicit browser confirmation.

The connector lets an assistant client (ChatGPT, Claude, …) read the documents of a
workspace, prepare a document from a file the operator uploads in the browser, read and
write the safe reminder settings, and prepare a WhatsApp message that a human confirms
before it is sent.

## Enable

Every variable below is required; a partial configuration stays disabled and fails closed.

- `ROMANI_MCP_ENABLED=true`
- `ROMANI_MCP_AUTH_MODE=local` or `external` — **never inferred**. `local` makes Romani its
  own authorization server, `external` means an external issuer mints the tokens and Romani
  only verifies them.
- `ROMANI_MCP_ISSUER=https://app.example/api/mcp/oauth` — in `local` mode this has to be the
  address of this deployment; in `external` mode it is the issuer of the external server.
- `ROMANI_MCP_RESOURCE=https://app.example/api/mcp` — the protected resource, also the
  audience of the access token.
- `ROMANI_MCP_ALLOWED_CLIENT_IDS=chatgpt,claude`
- `ROMANI_PUBLIC_BASE_URL=https://app.example`
- `ROMANI_MCP_ACTION_SECRET=<random 32+ bytes>`
- `ROMANI_MCP_JWKS_URI=…` — required in `external` mode, refused in `local` mode.

## The authorization server

In `local` mode Romani owns the authorization server:

- `POST /api/mcp/oauth/register` — dynamic client registration. The client id has to be
  allowed, and the redirect URIs are stored exactly as they are sent.
- `GET /api/mcp/oauth/authorize` — the consent page. It needs a Romani session, and the
  redirect URI has to be **registered for that client**; the comparison is exact.
- `POST /api/mcp/oauth/authorize/confirm` — the approval. It needs the session of the
  account, the proof of the page (a signed CSRF token that is bound to the account and to
  the session) and the origin of the site.
- `POST /api/mcp/oauth/token` — the token endpoint (authorization code + PKCE S256). The
  registration is checked again, a code is used once, and the identity link is created here.
- `GET /api/mcp/oauth/jwks` — the keys of this server. They live in the memory of the
  process, so a restart invalidates the tokens that were issued before it.
- `GET /api/mcp/oauth/.well-known/oauth-authorization-server` — the metadata of the server.

In `external` mode none of these routes exist. Romani publishes only the protected-resource
metadata, which names the external issuer, and it verifies the tokens against the
configured JWKS.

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

The reference of the file is claimed atomically and scoped to the workspace and the
account, so a document is created from it exactly once. A creation that fails gives the
reference back for a corrected attempt.

## The WhatsApp confirmation

`prepare_whatsapp_message` sends nothing. It stores the confirmation and returns the link
of the browser page. The message is only sent when the account confirms it there, and
everything that decides the send is checked again at that moment: the link, the account,
the role, the scope and the recipient (it has to exist, to be enabled and to carry the
number the confirmation was prepared for).

The approval is claimed atomically before the provider is called, so the message is sent at
most once — also when two confirmations race. An approval that was interrupted by a restart
stays consumed and is reported as `unknown`; it is never sent again. A provider result that
is not a clear acceptance is recorded as `unknown` and never retried automatically.

## Safety boundaries

- No arbitrary URL fetch. Files move only through the Romani upload handoff.
- No native ChatGPT handoff/transfer path.
- Access tokens are verified (issuer, audience, allowlisted client id, supported scopes).
  The external identity is mapped to a Romani account link; the account and the workspace
  have to be active.
- Mutation tools re-check the live scope, role, workspace and link at execution time.
- The operator can revoke the links of the account at `POST /api/mcp/links/revoke`; the
  revocation takes effect at once.

## Endpoints

- `GET /api/mcp/.well-known/oauth-protected-resource`
- `GET /api/mcp/oauth/.well-known/oauth-authorization-server` (local mode)
- `GET /api/mcp/oauth/jwks` (local mode)
- `POST /api/mcp/oauth/register` (local mode)
- `GET /api/mcp/oauth/authorize`, `POST /api/mcp/oauth/authorize/confirm` (local mode)
- `POST /api/mcp/oauth/token` (local mode)
- `GET/POST /api/mcp/upload-handoff/:id?token=…` (one-time browser upload)
- `POST /api/mcp` (MCP Streamable HTTP, bearer token)
- `GET/POST /api/mcp/confirm/:id?token=…` (browser WhatsApp confirmation)
- `GET/POST /api/mcp/links/revoke` (revocation of the links of the account)

## Local verification

```bash
npm run test:mcp
npm run test:mcp:browser
npm run typecheck
```

`npm run test:mcp` runs the whole suite of the connector over a real local HTTP server
with a synthetic issuer and a fake provider. `npm run test:mcp:browser` drives the
confirmation page in a real browser.

## Host interoperability note

This v1 was validated with a local synthetic issuer and synthetic data only. Real
ChatGPT/Claude host interoperability (OAuth client registration details, connector UX and
host-specific MCP transport expectations) is **not proven** by this checkout and should be
verified in a controlled environment before it is enabled for a real workspace.
