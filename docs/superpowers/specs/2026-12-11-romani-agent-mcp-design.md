# Romani MCP for Claude and ChatGPT

Status: scope approved by Waleed for Heavy delivery. OpenCode Big Pickle implements after plan review. Production activation and deployment require a separate decision.

## Design

Expose a remote Streamable HTTP MCP endpoint backed by Romani's existing application services. Prefer an in-process adapter because it can reuse workspace authorization and the document upload lifecycle. A separate sidecar would add a service credential and a second authorization path. A generic REST proxy would make every existing or future endpoint part of the connector's access contract. The selected adapter offers purpose-built tools with strict schemas and an explicit allowlist.

An operator links each assistant through OAuth. Use a standards-compliant authorization server with protected resource metadata and authorization code with PKCE. Register the actual client redirects supported by each target host. The external identity must be explicitly linked to a Romani account and workspace through an authenticated flow. Never derive workspace membership from a token email, tool argument, or common API key. Access tokens must be validated for signature, issuer, expiry, audience/resource and approved client/scopes. Re-read active user, current workspace role and suspension status before each invocation and sensitive dispatch. Effective permission is the intersection of OAuth scope, current user permission and the tool allowlist. Revocation takes effect before the next operation. MCP remains disabled by default and fails closed without complete configuration. The production OAuth issuer and connector registrations will be selected and verified at the separate rollout gate.

## Tools and acceptance

| Surface | Contract |
| --- | --- |
| Documents and catalog | List readable records and valid field options; create a document as an editor or owner with every field the existing create schema supports; create a supported category via the existing resource permission and validation. Reject guessed foreign IDs. No destructive tools in v1. |
| PDF and image upload | Reuse staged uploads and the atomic claim on create. Bind the upload to the current account and workspace. Enforce upstream size, format and actual content checks. If a client supports a verified attachment transfer, accept its controlled reference only. A Romani browser upload page is the portable path: authenticate as the initiating account, upload with existing controls, and return an opaque scoped reference. No arbitrary external URL fetching. Validate direct attachment support separately in Claude and ChatGPT. |
| Reminder and email settings | Owners can read/write explicitly allowed reminder settings, channel language and recipient lists. Merge individual recipient edits without overwriting concurrent settings. Preserve platform-only schedule changes and existing workspace enablement. SMTP passwords, provider keys, pairing controls and raw configuration are outside the tool catalog; configure credentials in Romani. |
| WhatsApp recipients | Owners can list, add and update allowed recipients using the existing normalization, consent and tenant rules. Return only data necessary for the caller's task. |
| WhatsApp message | An owner may prepare a message to an existing enabled recipient. Return the exact content and a confirmation link to Romani. An authenticated browser action shows the recipient and exact message before accepting a CSRF-protected human confirmation. The model cannot supply approval through a tool argument or execute the confirmation endpoint with its MCP token. Approvals expire in five minutes, bind the actor, workspace, recipient and exact text, and are single-use. Recheck eligibility at send time. Persist an atomic claim before the provider call. Retries, concurrent clicks, process restarts or ambiguous provider outcomes must not auto-send twice. Record accepted, rejected or unknown distinctly and return sanitized state. |

Every write uses server-side validation and returns a stable result or error. Audit mutations with actor, workspace, operation, result and correlation ID. Keep message bodies, documents, tokens and provider secrets out of logs and audit metadata. Keep any short-lived message payload separate from the audit log and remove it on terminal completion or expiry. Restore and backup access are outside v1.

## Validation and rollout

Exercise tool discovery, scopes and refusal paths with synthetic accounts in two workspaces. Verify document field and attachment round-trips, concurrent settings updates, the workspace schedule restriction, and one-send behavior with a fake provider. Verify real client connection and file transfer paths in an authorized staging environment before calling Claude or ChatGPT interoperability complete. Review the implementation PR with Codex and existing Romani gates. Any migration or auth change requires Waleed's approval after the gates pass.

References: [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [OpenAI MCP server guide](https://developers.openai.com/plugins/build/mcp-server), [Claude custom connectors](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp).
