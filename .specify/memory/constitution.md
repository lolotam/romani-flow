# Romani Constitution

## Core Principles

### I. Document integrity

Keep uploaded documents under human review until an explicit save. Respect the [activation
requirements](../../docs/ACTIVATION_PLAN.md) for real documents and external processing.

### II. Recovery evidence

Keep the database and attachments consistent in backups. Verify checksums and demonstrate
restoration in isolation before claiming recovery readiness. Preserve the [readiness
criteria](../../docs/READINESS.md).

### III. Evidence before integration

The manager records scope, risk tier and acceptance checks before work. For Medium and
Heavy, a separate test author works from the specification and owns all test changes.
The application implementer writes application code only. Preserve that separation during
fixes and escalation. Check the current revision and required reviews before merging.

### IV. Owner communication

Use Arabic for every message to the owner, including progress updates, questions, decision
cards, explanations and final reports, even when the request is in English. Keep English
only for technical terms, tool and model names, commands, paths, code identifiers, exact
UI labels and errors. Explain their meaning in Arabic. Keep project conventions for code,
commits and repository documentation.

### V. Release authority

Honor explicit holds, release prerequisites and project-specific checks. An approved
merge can trigger its existing automatic deployment. Manual deployment and production
migrations require separate owner approval, including a merge that applies a migration.
Report delivery and verified deployment separately.

## Project constraints

A merge to main triggers production deployment. Keep internal access details out of public
files and review evidence. Verify the required Node and browser checks. Existing holds on other
changes remain independent.

## Development workflow

Read this constitution at task start and on handoff. The manager includes its path and
relevant constraints in each brief. Before implementation and during review, check the
plan and proposed changes against them. Resolve conflicts before proceeding.

The [delivery policy](../../docs/delivery-pipeline.md) defines roles, checks and review
limits. For ordinary Medium work, planning includes producing and checking the task list.
Keep the complete Heavy workflow and stronger project requirements.

## Governance

Record owner-approved amendments here and explain their scope in the pull request.
Increment the major version for incompatible changes, the minor version for additions,
and the patch version for clarifications. Update the amendment date and check the links
in [AGENTS.md](../../AGENTS.md) and [CLAUDE.md](../../CLAUDE.md). An unresolved conflict
with an owner decision or a hold must be raised with the owner before the affected action.

**Version**: 1.0.0 | **Ratified**: 2026-12-22 | **Last Amended**: 2026-12-22
