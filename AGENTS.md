[byterover-mcp]

[byterover-mcp]

You are given two tools from Byterover MCP server, including
## 1. `byterover-store-knowledge`
You `MUST` always use this tool when:

+ Learning new patterns, APIs, or architectural decisions from the codebase
+ Encountering error solutions or debugging techniques
+ Finding reusable code patterns or utility functions
+ Completing any significant task or plan implementation

## 2. `byterover-retrieve-knowledge`
You `MUST` always use this tool when:

+ Starting any new task or implementation to gather relevant context
+ Before making architectural decisions to understand existing patterns
+ When debugging issues to check for previous solutions
+ Working with unfamiliar parts of the codebase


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
