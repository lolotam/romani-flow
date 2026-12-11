# Romani Agent MCP (v1)

Status: **disabled by default**. No real WhatsApp send happens without an explicit browser confirmation.

## Enable (local/dev only)

Set all required env vars (partial config stays disabled and fails closed):

- `ROMANI_MCP_ENABLED=true`
- `ROMANI_MCP_ISSUER=http://127.0.0.1:3001` (or your public base URL; HTTPS required in production)
- `ROMANI_MCP_RESOURCE=http://127.0.0.1:3001/api/mcp`
- `ROMANI_MCP_ALLOWED_CLIENT_IDS=chatgpt,claude`
- `ROMANI_PUBLIC_BASE_URL=http://127.0.0.1:3001`
- `ROMANI_MCP_ACTION_SECRET=<random 32+ bytes>`

## What v1 supports

- Read/search Romani documents and catalog (metadata, status, expiry, download link).
- Browser upload handoff (`create_document_upload_handoff` -> user uploads file in browser -> `create_document` consumes staged upload).
- Read/update safe settings keys and manage WhatsApp recipients (no secrets).
- Prepare a WhatsApp draft and return a **browser confirmation URL**. The actual send happens only after the signed-in Romani user confirms in browser.

## Safety boundaries

- No arbitrary URL fetch. Files move only through the Romani upload handoff or existing staged uploads.
- No native ChatGPT handoff/transfer path.
- Access tokens are verified (issuer/audience/allowlisted client id/supported scopes). External identity is mapped to a Romani workspace account link; account/workspace must be active.
- Mutation tools re-check live scope/role at execution time.
- Upload handoff tokens and WhatsApp confirmation tokens are one-time/expiring; confirmation claims are atomic and finalized as accepted/rejected/unknown/expired.
- Provider `unknown` send result is recorded as unknown and never auto-retried.

## Endpoints

- `GET /api/mcp/.well-known/oauth-protected-resource`
- `GET /api/mcp/.well-known/oauth-authorization-server`
- `GET /api/mcp/oauth/authorize` (browser, Romani session)
- `POST /api/mcp/oauth/authorize/confirm` (browser, Romani session)
- `POST /api/mcp/oauth/token` (local issuer mode)
- `GET/POST /api/mcp/upload-handoff/:id?token=...` (one-time browser upload)
- `POST /api/mcp` (MCP Streamable HTTP, bearer token)
- `GET/POST /api/mcp/confirm/:id?token=...` (browser WhatsApp confirmation)

## Local verification

```bash
npm run test:config
npm run test:mcp
npx tsc -p tsconfig.server.json --noEmit
```


## Host interoperability note

This v1 was validated with local synthetic issuer/tests only. Real ChatGPT/Claude host interoperability (OAuth client registration details, connector UX, and host-specific MCP transport expectations) is **not proven** by this checkout and should be verified in a controlled environment before enabling for a real workspace.
