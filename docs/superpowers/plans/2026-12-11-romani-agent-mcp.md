# Romani Agent MCP Implementation Plan

> Implement in the order below. Use synthetic accounts, files and transports throughout.

**Goal:** ship a disabled-by-default remote MCP connector with safe Romani reads and writes, file handoff and human-confirmed WhatsApp sending.

**Architecture:** mount a typed Streamable HTTP adapter in the existing Express process. Extract shared operations from REST handlers only when necessary, so REST and MCP use the same checks and SQLite services. Store credential links and confirmation state separately from ordinary settings.

**Tech stack:** TypeScript, Express, SQLite, existing validation schemas and test runner, official TypeScript MCP SDK pinned in the lockfile.

**Tier:** Heavy. Waleed approved documents, categories, settings, recipients and human confirmation before a real WhatsApp send. OpenCode Big Pickle implements. Review the plan once before dispatch and request Codex bot review of the implementation PR. Use [the design](../specs/2026-12-11-romani-agent-mcp-design.md) as the acceptance contract.

### 1. Establish a disabled-by-default connector and identity boundary

Files: `server/app.ts`, `server/config.ts`, new `server/mcp/router.ts`, `server/mcp/identity.ts`, `server/mcp/registry.ts`, `package.json`, lockfile, `scripts/verify-mcp-identity.test.mjs`.

- [ ] Pin the SDK compatible with repository Node and Zod, install through the lockfile and record the dependency delta. Keep the feature disabled when configured off and require explicit issuer, resource and client configuration before exposing the endpoint.
- [ ] Add protected resource metadata and standards-compliant authentication against a configured OAuth issuer. Verify the authenticated browser account when establishing or revoking an identity link. Bind validated issuer/subject/client to the stored Romani workspace and account. Share live role/suspension lookup with existing auth where practical. Use a dedicated migration only where persistence requires it, with the next free migration number and clean upgrade/restart tests.
- [ ] Enforce tool scopes in the registry and again before dispatch. Strictly reject arbitrary routes, unknown arguments and caller-supplied account/workspace overrides. Test missing/invalid token, wrong issuer/audience/client/scope, revoked link, downgraded role, suspended workspace and disabled runtime.
- [ ] The configured authorization server owns PKCE. Application linking must prove issuer/subject control through a verified issuer flow with server-held state tied to the authenticated browser session. Test role downgrade, membership change or link revocation during a held write, with zero writes or provider calls after denial.

### 2. Catalog, documents and attachments

Files: `server/routes/resources.ts`, `server/routes/documents.ts`, `server/routes/files.ts`, `server/services/documentService.ts`, new `server/mcp/documentTools.ts`, `server/mcp/uploadHandoff.ts`, `scripts/verify-mcp-documents.test.mjs`.

- [ ] Register `list_documents`, `get_document_fields`, `create_category`, `prepare_document_upload` and `create_document`. Use the actual repository field contract including optional values; expose only `document_types` for category creation. Keep managed fields, raw upload identifiers and generic routes out of tool inputs.
- [ ] Verify `name`/`name_ar` for document types and enumerate writable document fields from the repository contract, including number, issue date, notes and the Other ministry/entity-name case. Test MIME/content mismatch, a truncated image, two accounts inside one workspace, an unbound REST upload and a failed create followed by a corrected retry.
- [ ] Add a short-lived authenticated one-file browser upload handoff. Validate actual bytes and size before staging. Reuse document creation's atomic claim with mandatory account, workspace and handoff binding. Recheck authorization under the existing coordinator before mutation. Claude uses this browser upload flow. ChatGPT's optional native file-input adapter stays disabled unless its trusted download-origin policy and bounds are verified; use the browser flow by default.
- [ ] Exercise all supported create fields, PDF/image success, invalid bytes and sizes, duplicate claim, expired reference and attempts to read or attach another workspace's inputs. Preserve existing browser upload semantics.

### 3. Settings and recipients

Files: `server/routes/settings.ts`, `server/notifications/whatsapp/routes.ts`, `server/services/cronService.ts`, new `server/mcp/settingsTools.ts`, `scripts/verify-mcp-settings.test.mjs`.

- [ ] Register `get_reminder_settings`, `update_reminder_settings`, `get_email_settings`, `update_email_settings`, `add_email_recipient`, `list_whatsapp_recipients`, `add_whatsapp_recipient` and `update_whatsapp_recipient`. Create a safe output projection; allow only the fields listed by the tool schema. Reuse existing validators and shared write operations. Update email lists atomically against current stored values and preserve all untouched settings.
- [ ] Prove owner-only writes, normalization and deduplication, concurrency behavior, and refusal of secret fields, unknown fields and non-platform changes to the global schedule. Verify no implicit send happens as a tool side effect.
- [ ] Check owner-only settings reads, legacy admin compatibility and viewer/editor refusals. List the allowed settings keys explicitly, exclude AI and pairing keys, and run the email recipient read/dedupe/write in one guarded operation. New management recipients default to disabled.

### 4. WhatsApp confirmation and audit

Files: `server/whatsapp/messageClient.ts`, new `server/mcp/whatsappTools.ts`, `server/mcp/confirmation.ts`, `server/mcp/audit.ts`, `scripts/verify-mcp-confirmation.test.mjs`.

- [ ] Register `prepare_whatsapp_message` and `get_whatsapp_confirmation_status`. Render the confirmation in Romani from the stored immutable recipient and text, with browser-session authorization, escaped output and CSRF protection. Keep the browser confirmation action outside the MCP tool registry.
- [ ] Persist approvals and claim the pending record once before dispatch. Verify five-minute expiry, identity and live recipient status under the coordinator at claim. Reject destination/content drift and use the stored snapshot. Send through the existing workspace-specific WhatsApp transport. Keep manual approvals outside the automated retry queue. Provider rejection, retryable failure and uncertainty all consume the approval. On restart, an interrupted claimed approval stays consumed and is reported as unknown. Clear temporary message text on terminal state or expiry.
- [ ] With injected fake transport, verify zero calls before a real confirm, forged/expired/cross-user rejection, revocation during confirmation, concurrent confirmation, and a restart after an ambiguous provider result. Prove at most one outbound attempt per approval.
- [ ] Test GET/HEAD from a link preview, bearer-only POST, missing or foreign-session CSRF, foreign origin, modified input and escaped message text. Exercise the browser confirmation button with synthetic data. Test 20 concurrent confirmations plus crash recovery before the provider call and after provider acceptance. The durable transition is `pending → dispatching → accepted | rejected | unknown`; no terminal state retries.

### 5. Integration, checks and handback

Files: `scripts/verify-mcp.test.mjs`, new `docs/ROMANI_MCP.md`, existing `package.json`.

- [ ] Add `test:mcp` to the Node gate via the existing test entry point or explicit workflow step in this feature PR only where needed to establish coverage. Preserve every existing check. Document metadata, client registration, tool scopes, file handoff, migration, audit and operator disable/revoke behavior. Keep secrets outside examples.
- [ ] Run the focused suite and existing typecheck, lint, build, forms, config, WhatsApp, email, workspace and local API verification. With a local MCP client, prove discover/invoke and negative transport cases end to end. Record what can only be validated on authorized staging.
- [ ] Return commits, exact paths, test commands and results for manager review. Manager publishes an implementation PR, requests Codex bot review and verifies CI at the reviewed head before presenting the required Heavy merge decision. Implementation does not grant deployment, production credentials, third-party registration or live messaging.
