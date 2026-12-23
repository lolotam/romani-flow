## Unified delivery pipeline v1.0

Before starting or accepting a handoff, every manager, implementer, test author and reviewer
must read the [project constitution](.specify/memory/constitution.md). Include its path and
applicable constraints in delegated briefs. Reply to the owner in Arabic throughout, including
progress, questions, decision cards and reports. Use English only for technical terms and
exact identifiers.

Read the [binding delivery policy](docs/delivery-pipeline.md) before starting. The manager selects and starts Light, Medium or Heavy automatically. Medium and Heavy require an independent test author and at most three shared Neon High and Codex Bot rounds. Further rounds need owner approval. P0/P1 block merge. Track safely deferred P2/P3 in GitHub.

Managers may merge all tiers after green CI and required reviews, including existing automatic deployment on merge. Preserve local checks and holds. Manual deployments and production migrations need separate approval. This policy replaces earlier tier-selection, staffing, review-count and routine merge instructions.

### Reporting and independent controls

- Every merge report summarizes the active plan: completed work, remaining main tasks/subtasks, and recommendation. End with **المطلوب منك**, **الخطوة الجاية اللي أنصح بيها**, and **ملاحظة**.
- Server access, secrets, manual deployment, production migration and HOLD/freeze controls remain Waleed's. No frozen/deferred work is revived. Existing CI optimization and measurement obligations remain independent; this document does not authorize merging another PR.

### Curemed access for R and W

- Waleed identified Curemed's `curemedkw` project (T3 project `CureMed_Manager`, ID `9cf53e51-186b-4d12-aaeb-400ada6eb396`) as the reference for SSH and Dokploy MCP access. For authorized Romani work (`Romani_waleed`, ID `b884339d-3668-4d81-a5da-49b4b7040b87`), check the current project's connections first. Keep the two applications' deployment targets strictly separate.
- Registered on the `Romani_waleed` project scope on 2026-12-21 (Medium, explicitly authorized by Waleed) with the same non-secret settings as `CureMed_Manager`. Secrets are stored in T3 and are not copied between projects. The registration did not change `CureMed_Manager` or the environment level, which lists no Curemed server.
  - `curemed-ssh`: remote HTTPS MCP server with a stored `Authorization` header. CureMed SSH access in T3 uses this server, not a local `~/.ssh/config` host alias.
  - `curemed-dokploy`: stdio MCP server (`npx -y @dokploy/mcp@0.30.7`) with a stored API key. It lists write and destructive tools for its whole instance, not only for Romani.
- Status on 2026-12-21, in the first session after registration: `curemed-dokploy` started and exposed its tools, but nothing was called, so its key is unverified against the live host. The server behind `curemed-ssh` rejected the stored `Authorization` header (HTTP 401). That value cannot be read back from T3, so the header has to be entered again with a valid token before this server can be used.
- This repository is public. Keep Curemed's server, panel and MCP endpoints out of it: read them from the T3 MCP settings and report only connection names and availability.
- Recheck availability each session with `t3_mcp_servers_read` (environment level and `Romani_waleed` project ID `b884339d-3668-4d81-a5da-49b4b7040b87`) before relying on this snapshot. If authorized to connect, confirm the target against [docs/DOKPLOY.md](docs/DOKPLOY.md) and the Romani domain `romani.curemedkw.com`.
- In this harness, `request_secret` returns no result after about one minute even with a larger `timeoutMs`, and `fields` cannot be combined with `delivery: "secretRef"`. Confirm Waleed is ready with the value copied, then open one card per value.
- Keep keys, tokens and passwords in T3's approved credential store; never copy secrets into the repository. This note grants no server access, MCP/configuration changes or deployment authority. Waleed approves each server action and its target separately.
