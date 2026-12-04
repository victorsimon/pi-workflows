# AGENTS.md

Keep changes small and scoped. Preserve human approval gates, exact write scopes, and isolated worktrees. Never auto-approve, auto-integrate, or replay uncertain work. Do not commit credentials, session logs, or generated artifacts.

## Read before changing the relevant area

- **Workflow behavior and safety:** [Workflow contract](README.md#workflows-workflow_run) and [security limits](README.md#security-limits).
- **Code comments:** Prefer self-explanatory code. For exceptions, suppressions, and scoped review, read [Code comments](docs/comment-policy.md).
- **Tests:** Run `npm run check` and `npm test`. For Docker checks or background writers, use the [Docker-enabled suite](README.md#development).
- **Campaign protocol:** For sequencing, approval binding, concurrent publication, or recovery, follow the [protocol change gate](ASSISTED-CAMPAIGNS.md#protocol-change-gate), including TLC.
