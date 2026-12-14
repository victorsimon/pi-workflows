<div align="center">

# 🕸️ pi-workflows

**Delegated agents and approved dependency workflows for Pi — without Orca**

---

</div>

Pi normally does everything in one context. **pi-workflows lets it delegate focused work to separate read-only agents and run approved DAGs of readers, scoped writers, Docker checks and an independent reviewer — and you approve every step that matters.**

- 🔍 **Delegated agents** — one-off read-only exploration in an independent Pi process
- 🕸️ **Dependency workflows** — 1–16 node DAGs with explicit dependencies, results and limits
- ✋ **Human gates** — plan approval, model/effort per category, optional budgets, and a separate patch decision
- ✍️ **Scoped writers** — up to 4 exclusive writers, 8 exact files total, each in its own private Git worktree
- 🐳 **Isolated checks** — only approved commands, in local Docker: offline, non-root, read-only
- 🧾 **Evidence** — SHA-256 artifacts, sealed manifests, independent review bound to exact evidence
- 🌙 **Background runs** — an independent supervisor survives closing Pi; reconnect never approves
- 🧭 **Bounded replanning** — opt-in DAG revisions, each with its own human approval
- 📊 **Dashboard** — live status, tokens and cost with `/workflow` or Ctrl+Alt+W

> **Execution completed is not a verified change. Nothing is ever integrated automatically into your branch.**

## Status

| Area | State |
|---|---|
| Phases 1–5: delegation, DAG, budgets, single writer, evidence/verification, durable history and recovery | ✅ Implemented, validated with real models |
| Phase 6: background supervisor with remote patch approval | ✅ Implemented, validated with real models |
| Phase 7: bounded dynamic planning (foreground and background) | ✅ Implemented, validated with real models |
| Phase 8: multiple writers with sequential isolated integration | ✅ Implemented, validated with real models |
| Low/Medium/High categories with per-project model/effort preferences | ✅ Implemented, validated with real models |
| Phase 9: opt-in auto, paired benchmark, plan templates | 🟡 First delivery; real comparable micro-benchmark done, representative evaluation pending |
| Machine reboot recovery | ⏳ Deferred to the end of the project by user decision |

Reader agents still have no OS sandbox; there is no exact billing cap and no automatic resume. Full plan and exit gates: [ROADMAP.md](ROADMAP.md). Real-model runs, hashes and usage: [docs/VALIDATION.md](docs/VALIDATION.md).

## Quick Start

```bash
# Try without installing, from the project you want to explore
pi -e /path/to/pi-workflows/src/index.ts

# Or install, then /reload in an open session
pi install /path/to/pi-workflows
```

Then ask, for example: *"Use workflow_agent to find the parser and its tests; return paths and findings without modifying anything."* The model may call:

```json
{ "task": "Find the parser and its tests. Return paths and explain how they connect. Do not run or modify files.", "timeoutSeconds": 120 }
```

To uninstall: `pi remove /path/to/pi-workflows` and `/reload`.

## Features

| Tool / feature | What happens |
|---|---|
| 🔍 **`workflow_agent`** | One read-only delegated agent; session model, effort `off`; waits for the result |
| 🕸️ **`workflow_run`** | Proposes a DAG; you approve plan, profiles, budget; host runs it with evidence |
| 📥 **`workflow_result`** | Reads a background job's final result and usage (usage imported at most once) |
| 🤖 **`workflow_auto`** | Opt-in router (`/workflow auto on`): one reader, or 2–4 readers + synthesis, through the same approval |
| 📋 **Assisted campaigns** | Human-paced ledger for N sequential iterations — see [ASSISTED-CAMPAIGNS.md](ASSISTED-CAMPAIGNS.md) |
| 📊 **Dashboard** | `/workflow` or Ctrl+Alt+W; live widget, per-node usage, cancel with **c + Enter** |

### Commands

| Command | What it does |
|---|---|
| `/workflow` | Open the dashboard (also **Ctrl+Alt+W**) |
| `/workflow history` | Reload confirmed results of this project's runs |
| `/workflow list` | List background jobs |
| `/workflow inspect job-…` | Inspect a background job |
| `/workflow reconnect job-…` | Explicitly adopt control of a job (never approves anything) |
| `/workflow cancel job-…` | Cancel a job this instance controls |
| `/workflow review job-…` | Human decision on a background patch, bound to exact evidence |
| `/workflow revise job-…` | Human decision on a background DAG revision |
| `/workflow auto on\|off\|status` | Opt-in auto routing for this session only |
| `/workflow assess run-ID` | Record a human rating for a benchmarked run |
| `/workflow benchmark CASE` | Compare tagged runs of a benchmark case |
| `/workflow reuse run-ID` | Turn a verified run's plan into an editable template (no execution) |
| `/workflow campaign …` | Assisted campaigns: `new N`, `open`, `link`, `close`, `finish`, `stop`, `status`, `list` |

## Delegated agent: `workflow_agent`

Runs one task in an independent Pi process over RPC.

| Property | Behavior |
|---|---|
| **Model** | The session's provider/model, current working directory, reasoning `off` |
| **Context** | Not inherited: include the task and all relevant context |
| **Tools** | Fixed: `read`, `read_chunk`, `grep`, `find`, `ls`. No shell, no writes |
| **`read_chunk`** | Reads UTF-8 by byte offset (≤ 8192 bytes/call), including very long lines; follow `nextOffset` to `totalBytes` |
| **Discovery** | Discovered extensions, MCP, skills, templates and context files are disabled; only the trusted `agent-read.ts` helper loads |
| **Trust** | Trust-gated project resources ignored (`--no-approve`); global model/auth config kept. Extension-only providers are unavailable |
| **Network** | `--offline` stops catalog refreshes, **not** provider calls |
| **Session** | No auto-retry, no auto-compaction, no resume, child sessions not persisted |
| **Concurrency** | One delegation or active workflow per instance; the call waits. Not background |
| **Deadline** | 120 s by default, 1–600 s. Cancel, branch change, or session close/reload kills the child |
| **Success** | Only after `agent_settled`, a complete final reply and valid stats |
| **Result** | Final text plus usage/cost reported by the child (aggregate, no reliable per-category split). Failed calls may consume tokens without stats |
| **Limits** | 4 MiB per RPC record, 32 MiB total traffic; 1 agent, 200,000 observed tokens, 256 KiB final text. 50 KB–256 KiB: visible text truncated to 2000 lines/50 KB, full text in a private temp file (no purge) |

## Workflows: `workflow_run`

After `/reload`, ask the agent to propose a plan with `workflow_run` (read-only by default). Before anything runs:

1. **The DAG is accepted as proposed — no on-screen summary or JSON editor.** A private Markdown document is written outside the repository and Pi says where. It contains tasks, dependencies, Low/Medium/High classification with reasons, scopes, checks, limits and run conditions. The agent classifies each node with `reasoning: {level, reason}` by real complexity, not by role; no extra classifier runs. If it doesn't fit, cancel and ask for another proposal — editing the `.md` does not change execution.
2. **Per category present**, Pi asks for a **provider/model** (available and authenticated) and then a **compatible effort**. Same model for all or different ones; a High need may get medium effort if you choose. The project's last assignment is offered first when still available, and must always be confirmed.
3. **"Enable budget limits?"** — **No** is first and the default. It never disables technical limits (agents, duration, result bytes), only token/cost thresholds. **Yes** opens a small editor with suggested values. Esc cancels without launching agents or saving profiles.
4. The same `.md` is updated with effective models/efforts, budget mode, pinned images, rates and conditions. A **short final confirmation** authorizes that plan and configuration — not automatic integration. No node starts before it. Cancelling saves nothing; preferences are saved after accepting and never authorize future runs.

Only the initial proposal is simplified: dynamic revisions and the patch decision keep their full gates and evidence.

### Proposal document

Created in a private temp directory `pi-workflows-proposal-…/plan.md` (`0700`/`0600`), outside the Git repository. It is for reading, not an edit channel. SHA-256 is checked before and after confirmation; tampering blocks the launch. The approved bytes are copied into immutable `approval-document.txt` evidence. No automatic purge — do not include secrets.

Internal proposal format (not opened for editing):

```json
{
  "title": "Explore implementation and tests",
  "defaultEffort": "off",
  "concurrency": 2,
  "nodes": [
    { "id": "code", "title": "Implementation", "task": "Find entry points and main modules.", "expectedResult": "Paths and responsibilities with evidence.", "dependsOn": [], "reasoning": {"level":"low","reason":"Locate known entry points without designing changes."} },
    { "id": "tests", "title": "Tests", "task": "Find existing tests and explain what they cover without running them.", "expectedResult": "Paths, observed coverage and gaps.", "dependsOn": [], "reasoning": {"level":"medium","reason":"Relate tests to behaviors and gaps."} },
    { "id": "summary", "title": "Synthesis", "task": "Synthesize dependency findings, separating facts from hypotheses.", "expectedResult": "Checkable summary with references.", "dependsOn": ["code", "tests"], "reasoning": {"level":"medium","reason":"Cross-check findings."} }
  ]
}
```

The category describes estimated need; `effort` is an independent human choice filtered by model compatibility. The confirmed plan holds `profiles` with one `{provider, model, effort}` per category present; each node resolves through that table, with no arbitrary per-node overrides. Changing `/model`, session effort or preferences later does not affect the run.

### Per-project model/effort preferences

| Property | Behavior |
|---|---|
| **Stored** | Provider, model ID and effort only — **no credentials** — in `<agentDir>/workflows/preferences/<SHA256 of canonical cwd>/<low\|medium\|high>.json` (`0700`/`0600`) |
| **Scope** | Per canonical cwd (same as history); subdirectories are separate, aliases match. No global preferences, no consent cache |
| **Updates** | Atomic per category; other categories keep theirs. Suggestions only, never authorization |
| **Unavailable** | Missing model or incompatible effort → warning and a new selection; never silently substituted. Corrupt/non-private files are ignored with a warning |
| **Save failure** | Blocks starting agents; an interrupted multi-category save may keep some confirmed choices, still as suggestions |
| **Legacy plans** | Plans/history without `profiles` keep their common model and `defaultEffort`/`effort`. A DAG without `reasoning` gets a **provisional** classification from the old effort, marked as such; cancel and re-propose to correct it |

Logs, dashboard and results expose category, per-node model and requested/effective effort; `details.profiles` holds the table. `workflow_agent` is unchanged (session model, effort off).

### DAG limits and failures

- **Shape:** 1–16 nodes; concurrency 1–4 (default 2). Unique IDs, existing dependencies, no cycles. Each node declares a task and expected result; extra fields (per-node models, a fake `approved`) are rejected. Capabilities: `read`, `write`, `review`, `plan`, plus approved Docker check commands — never arbitrary permissions or host commands.
- **Agents:** all delegated processes get the same **read-only** tools, no shell, discovered extensions or MCP (only the `read_chunk` helper). A `write` node returns JSON proposals; the host validates and writes. `workflow_run` requires the TUI; RPC/print mode is rejected, with no approval bypass.
- **Effort:** per category, chosen and confirmed in its selector; conflicting per-node overrides are rejected. Per-node deadline 120 s by default, up to 600.
- **Pre-launch checks:** model availability/auth and effort compatibility are rechecked before each node; a change blocks the node and asks for a new proposal. The child verifies over RPC that the effective provider/model/effort match **before sending the prompt**; if Pi adjusted them, it fails without running the task.
- **Failure propagation:** a node launches only when its dependencies succeeded. A failure/timeout blocks its descendants; independent branches continue. Global cancellation stops new launches and waits for active children to clean up.
- **Inputs:** a node receives its task/expected result and **direct** dependencies only — never the main conversation or other branches. **Prefixes are never truncated**: results too large to inline (8k chars for readers, 4k for writer/review/planner) are passed as a reference to the full artifact (path/hash/bytes); the host inlines it whole if it fits, otherwise requires complete verified `read_chunk` reads. A missing reference or content blocks the consumer; never `truncated: true`. Data and instructions stay separated as untrusted content.
- **Results:** the parent gets statuses and terminal-node results; intermediate results are in the dashboard. The global result is an error unless every node completes.
- **Usage:** child usage is aggregated once in the tool result. Partial usage is marked incomplete; missing cost is never invented. Not an invoice.

## Budgets (`limits`)

Asked **after** profiles, always defaulting to **No**, never remembering a previous Yes. The final Markdown records the exact mode and values.

| Mode | Behavior |
|---|---|
| `spendingLimits: false` | No stop on tokens/cost (suggested values shown without threshold). Usage still collected. **Spending continues** until technical limits or cancellation |
| `spendingLimits: true` | Token and (if set) cost thresholds apply. Not exact billing caps. Missing cost suggestion: 0.3 USD, editable, **not an estimate**; the field can be omitted |

Agents, duration and bytes are enforced in both modes. Invalid edits, too few agents for the DAG or extra fields are rejected before launch. Legacy plans without `spendingLimits` keep their historical behavior; new TUI runs require the choice, fixed in approval, history, evidence and supervisor.

| Field | Default | Max |
|---|---:|---:|
| `maxAgents` | 16 | 16 |
| `maxDurationSeconds` | 600 | 3600 |
| `maxTokens` | 200,000 suggested; inactive when budget is No | 10,000,000 |
| `maxResultBytesPerNode` | 262,144 (256 KiB) | 4,194,304 |
| `maxResultBytesTotal` | 1,048,576 (1 MiB) | 16,777,216 |
| `maxReportedCostUSD` | No threshold; 0.3 suggested when enabling | 1000 |

- **`maxAgents`** counts delegation reservations/attempts, not turns or provider requests; not refunded on failure. A plan cannot ask for more nodes/concurrency than its agent budget.
- **Duration** starts **after confirmation**, includes snapshot preparation and nodes, triggers abort and blocks new calls; cleanup may run longer. Human patch review does not count. Not a CPU/RSS limit or millisecond guarantee.
- **Result bytes** count UTF-8 bytes of agents' final texts before retention/application — not logs, temp copies or the Git snapshot. The generated patch is separately capped at `maxResultBytesTotal`.
- **Tokens/cost** are **observational thresholds** using the max seen per agent, not the sum of events. Hitting one aborts active agents, launches nothing new and waits for shutdown; the first stop reason is kept. Usage can arrive late, be missing or grow from calls in flight; missing telemetry is shown as unknown, never zero. **No billing cap is guaranteed.**
- Raising a limit needs another approved proposal. The dashboard shows budget, known usage and stop reason; the global result distinguishes `budget_exceeded`.

## Scoped writers

A plan can include writer nodes like this:

```json
{
  "id": "change",
  "title": "Propose a small change",
  "task": "Update src/parser.ts per the previous findings, keeping validation and errors.",
  "expectedResult": "JSON proposal with the full content of the allowed file.",
  "dependsOn": ["analysis"],
  "mode": "write",
  "writePaths": ["src/parser.ts"]
}
```

| Rule | Behavior |
|---|---|
| **`writePaths`** | 1–8 **exact files relative to the Git root**, **8 paths in total** across writers. No globs, directories, traversal, absolute paths, Windows separators or case aliases. Readers cannot declare them |
| **Repository** | Trusted project, Git with a committed, clean `HEAD`. Staged changes, untracked non-ignored files and index-flag-hidden changes are rejected. Never stash, reset or commit your changes |
| **Worktree** | Approval shows root, base commit, scope, tools and budgets. After confirming, a private worktree is created from raw blobs: no hooks, smudge/clean filters, fsmonitor, external diff or textconv. Git commands run on the host with fixed arguments |
| **Snapshot limits** | Regular files, ASCII paths, ≤ 2000 files, 4 MiB/file, 64 MiB total. Symlinks, submodules, hardlinks, partial/promisor clones and filter/CRLF divergence rejected. Ignored files not copied |
| **Exclusivity** | Each writer works from its own snapshot of the approved base and stays **exclusive** (no other agents) while proposing and while the host applies/validates. Dependencies carry findings, not code between writer worktrees. Not read confinement: agents can still read absolute external paths |
| **Output** | Only `{"changes":[{"path":"src/parser.ts","content":"full content"}]}`. All changes validated before writing: UTF-8 create/update only — no delete, rename or mode change. `.git`, hidden components and protected instruction/config/autoload files (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`, some manifests and lockfiles; see `validateWritePaths`) are denied |
| **Host checks** | Rejects links, special files, aliases, pre-existing ignored targets, source changed since approval and out-of-scope worktree changes. The model's summary is never trusted; the full tree is re-audited and the diff is generated between Git objects, unfiltered |
| **Second confirmation** | If the workflow completed with changes, the panel closes to show the diff and ask whether to save the patch for **manual integration**. Declining publishes nothing |
| **Publication** | A reference to the private, immutable `diff.patch` (`0600`) is published with root/base. **No** `git apply`, merge, checkout or cherry-pick. Review the patch and your repo state before integrating — it may contain wrong or malicious code |
| **Cleanup** | Worktrees are removed after finishing, failing or cancelling. A failed cleanup keeps the private directory and reports its path; Git locks are never stolen. Shared objects may remain until Git GC; the extension never runs GC |

This is not an OS sandbox and does not protect against hostile processes under your UID. Prevention rests on agents having **no write tools and no shell**; the host applies bounded proposals. Direct write tools will not be enabled without additional isolation.

## Evidence and verification

### Completion is not verification

- `details.executionState` describes graph execution. `details.verification` describes **only** declared checks and model review — not general correctness or a security certification.
- A change gets `verification.status: "passed"` only with at least one approved check returning 0 with confirmed cleanup, a separate reviewer with a valid verdict and exact references, and an intact snapshot/diff.
- Without tests or review: `state: "unverified"`, flagged error and explicit warning, even if the writer finished. Such a patch can be saved for manual inspection but **never becomes verified by approving its publication**.
- Failed/incomplete tests, invalid JSON, invented references or modified evidence never yield a verified patch. A failed check blocks the dependent review; no agent is spent approving a known failure.
- The reviewer (`mode: "review"`) is a separate Pi process without the writer's context and must depend directly on **all** writers; one per run. It returns only `{"verdict":"pass"|"fail","evidenceRefs":["id@sha256"],"findings":[]}`. The host supplies snapshot/diff/check/integration refs and requires **complete delivery** of those files, check logs and per-writer evidence before accepting the verdict. Copying refs without receiving the data fails. This proves **delivery**, not comprehension.

### Artifacts

Each confirmed run keeps a private persistent directory per project/run (`0700`, files `0600`): approved plan and pinned configuration, full retained results, bounded events, diff, SHA-256 snapshot inventory, check output and facts, and a final `manifest.json` (also on handled failure/cancellation, if storage allows). A retention/integrity failure prevents announcing verification.

Results include paths and `id@sha256` refs; `details.evidence` adds the manifest path and SHA-256. `complete` means set integrity/retention, **not functional correctness**. A changed artifact invalidates verification.

No reasoning blocks or tool arguments are stored; events record start/config, tool name, close and final usage. The plan, approved commands, results and test logs are kept and may contain private data — do not include secrets. Up to 256 events/node and 8 KiB/event with truncation markers; errors capped at 8000 chars. Set limit: `2 × maxResultBytesTotal + 8 MiB`, with 1 MiB reserved for the manifest. No automatic purge. `workflow_agent` does not create this bundle.

### JSON contracts between nodes

```json
"outputContract": { "fields": [
  { "name": "paths", "type": "strings" },
  { "name": "summary", "type": "string" }
] }
```

All fields are required, no extras. Types: `string`, finite `number`, `boolean`, `strings` (≤ 256 strings); ≤ 16 unique fields. No external schemas, `$ref`, code or model-supplied regex. Invalid JSON fails the producer and blocks consumers, which receive the validated object and its original text (or the full artifact with verified delivery — never truncated JSON). Writer and reviewer have fixed formats.

### Isolated, approved checks

Writer plans can add up to 8 `checks`, declared in the plan and confirmed before agents launch — **never** taken from writer/reviewer output:

```json
"checks": [{
  "id": "contents",
  "image": "alpine:latest",
  "argv": ["/bin/sh", "-c", "printf 'After the test.\\n' | cmp -s - message.txt"],
  "timeoutSeconds": 10
}]
```

| Property | Behavior |
|---|---|
| **Docker** | **Local Unix socket**, Linux engine with seccomp and memory/pids/CPU/swap limits. Image must be pre-installed and is pinned by ID before confirmation. No pulls, no installs, **no host fallback**. Images with declared volumes rejected |
| **Container** | Approved argv replaces entrypoint/CMD; no healthcheck. User `65534`, network `none`, read-only rootfs, all capabilities dropped, `no-new-privileges` |
| **Mounts** | Only a copy of the snapshot at `/workspace`, read-only and **without `.git`**. Never the original repo, Docker socket, home or credentials. Empty Docker client config, no host proxies/env |
| **Limits** | 1 CPU, 512 MiB memory/swap, 32 pids, 64 MiB `/tmp` tmpfs (`nosuid,nodev,noexec`). Timeout 30 s default, 120 s max, within the global deadline. Combined stdout/stderr capped at 64 KiB; overflow cannot pass |
| **Cancellation** | Container is created before starting to avoid races. Timeout/cancel remove it and wait for the client; uncertain cleanup means failure. A dead daemon may require manual inspection by name `piwf-…` |
| **Freshness** | The writer stays exclusive during checks; snapshot/diff/evidence are re-checked after review |

You must trust Docker and the image. Tests may be weak or just `exit 0`; passing them plus review does not guarantee correctness. Tests needing project writes, network or missing dependencies **fail** — permissions are never widened.

## Input integrity between nodes

The historical half-truncation bug is fixed: results of 10823/11680/26616 chars no longer silently become 2705/2920/6654-char prefixes. Execution/retention budgets and message capacity are separate; raising tokens neither fixes nor enables cuts. Original results — and, for host-transformed outputs such as a writer summary, the exact artifact consumers will read — are retained.

`read_chunk` (no shell, no writes) pages UTF-8 by byte offset, respects character boundaries/BOM and returns content, next offset, total size and chunk hash — fixing native `read` on single lines over 50 KiB. The host validates each read against the expected artifact bytes, merges ranges and requires full coverage; errors, gaps, wrong versions, snippets and model claims do not count. A native full read also counts if the bytes match exactly.

Each attempt stores `node-…-prompt.txt` (the **exact task message sent over RPC**, not the provider's full internal prompt) and `node-…-inputs.json` (source ref/hash/bytes, inline vs. reference, start acknowledgement, delivered ranges, completeness). `inputsRef`/`inputComplete` appear in logs and history; revisions invalidate older references. These may duplicate approved private content — do not include secrets.

The reviewer must receive the full host check data, not just refs; a pass without complete delivery of a required input fails with no publication. Old histories are not rewritten and their delivery is not retroactively attested. Existing quotas stay: if a read doesn't fit or finish, it fails explicitly — no limit raises, model swaps or retries.

## Persistence and recovery

| Aspect | Behavior |
|---|---|
| **Location** | `<agentDir>/workflows/<SHA256 of canonical cwd>/run-<timestamp>-<UUID>/` (honors `PI_CODING_AGENT_DIR`); nothing in the repository. Keeps origin session, approved config/pinned image, base and a Pi/Node/executor version identity. Run UUIDs are stable; `w1` aliases are display-only |
| **Files** | `identity.json` fixes identity/config. `journal.jsonl` appends bounded events with `fsync`. `checkpoint.json` is published via private temp + `fsync` + rename + directory sync, serialized. Intents are recorded before delegating, creating worktrees/containers, applying and publishing |
| **Sealing** | `manifest.json` is sealed by `commit.json` with identity/manifest/journal hashes after children/checks close and the worktree is cleaned. A manifest without that commit **does not confirm completion** |
| **Restore** | On start, reload or session/branch change, saved results of the **same canonical cwd** are restored, even from other sessions. `/workflow history` re-reads them. History is never injected into the model context and usage is never re-added to Pi's counters |
| **Uncommitted runs** | Writers **uncertain**, other nodes **interrupted**; readers with checkpointed result and contract recoverable. Such a run may still be alive in another process — this instance neither supervises nor cancels it. No retries, publication, integration, cleanup or model calls during recovery |
| **Freshness** | Executor/Pi/Node version, `HEAD` or recognized Git file changes → `stale`. Unsupported or unclean snapshots → **unknown**. A historical `passed` is not shown as current without commit and current freshness. Covers the canonical Git snapshot only, not ignored/external files or mutable providers |
| **Validation** | Version, size, directory membership, regular files (no symlinks/hardlinks) and hashes are checked before display. Corrupt data or unknown versions are skipped with a warning. Hashes detect changes; they do not authenticate against an attacker with your UID |
| **Retention** | View of up to 50 workflows; the rest stays on disk. Over 10,000 entries per project asks for manual archiving. Identity, checkpoint and journal capped at 1 MiB each. **No global disk quota or automatic purge** — runs contain private code, tasks, commands and logs |

Recovery restores **results, not operations**: no exactly-once execution, cross-run cache, or treating a write as safe to repeat. Tested on macOS with a local filesystem using POSIX primitives; Windows, power loss and network volumes are unverified.

## Background supervisor

Add `"background": {"onExit":"continue"}` or `{"onExit":"cancel"}` to the proposal. Model selection, effort, limits and the exact TUI confirmation still happen **before** authorizing execution. No `approved` flag, no public headless start, no new agent permissions.

- **Scope:** read DAGs or up to four exclusive writers with disjoint areas, combined checks/review and JSON contracts. The supervisor revalidates the same repository and **image IDs** — no tag re-resolution, pull or fallback. A source/base change at start fails before any model is called.
- **Process:** one separate Node process per run; no global daemon or second scheduler. Same DAG, RPC, budgets and evidence. Launch returns a `supervisorId` (`job-…`) — **not completion or verification**. If the handshake is lost, inspect that ID; never relaunch automatically.
- **Exit policy:** `continue` keeps working (and spending) without Pi/TUI. `cancel` cancels on exit/reload/session or project change; after an abrupt client crash the owner lease expires within 30 s, plus cleanup. Closing the panel with Esc does not affect the lease. The global deadline includes supervisor/model preparation and never grows on reconnect.
- **Control:** private Unix IPC, random instance identity, local secret, canonical project and session/client owner. Start is reserved before fork, with a one-use authorization over the parent's private IPC bound to plan and version. **No socket command starts tasks.** Processes are never killed or restarted via a stored PID.
- **Adoption:** another Pi instance on the same project can observe a run; `/workflow reconnect job-…` explicitly adopts it with an owner generation, revoking the previous controller. Reconnecting a finished run shows the stored result and reactivates nothing.

### Patch review in background

When writer/checks/reviewer finish, the run enters **`awaiting_publication`**, keeps the private worktree and waits up to 120 s for the decision (outside the agent budget; no models relaunched). With `continue` you can close Pi, reopen, `reconnect`, then **`review`**. **Reconnecting never approves.**

`review` shows the full diff and verification and validates SHA-256, private path and evidence proof before asking. The authenticated decision is bound to run/instance/owner/generation, nonce, diff/snapshot, base, paths and evidence hash; an owner change invalidates it. The one-use decision is recorded before resolving; allowed source, tree, diff and all artifacts are re-checked before publishing. Reject/cancel/expiry publish nothing. A consumed decision means finalization is in progress, not permission to repeat. A crash mid-way is inspected as uncertain, never resumed. Only the diff pointer is published: **nothing is integrated**.

### Results, usage and storage

- The dashboard/widget shows progress and budget; **c + Enter** cancels a run controlled by this instance only. The final notice is stored in the session and shown in a connected TUI without triggering a model turn. Unreachable supervisors with non-terminal state show as **uncertain**, never as confirmed alive or as permission to relaunch.
- **`workflow_result({"id":"job-…"})`** fetches terminal output after re-validating evidence. Do not poll it for progress; the dashboard polls without model calls. Background usage is imported into Pi's native counter **at most once, from the original session**, with an exclusive persisted receipt per job; other sessions read stored usage without re-adding it. A crash between claim and delivery may leave native usage incomplete; it is never re-imported. Not an invoice or exactly-once guarantee.
- Control records: `<agentDir>/workflows/supervisors/<cwd-hash>/job-…/` (private, with approval, checksummed snapshot and usage receipt). **`control.json` contains a control secret — do not share it.** Socket in private temp dir `/tmp/piwf-…`. No global quota or purge; up to 50 recent records shown, keeping known active runs supervised. The secret guards against client mistakes, not malicious same-UID processes.

Tested on local macOS/POSIX; Node 22.19+ with a TypeScript entry outside `node_modules` (compile the worker to JS before shipping as an npm package). No startup service; jobs are not resumed after a machine reboot. A dead supervisor or stale socket means uncertain state and manual diagnosis, not replay.

## Bounded dynamic planning

Opt-in for **foreground or background**: add `maxRevisions` (1–3) and a `mode: "plan"` node. Without it the DAG is static. The max bounds proposals/cycles, including failed or rejected ones; there cannot be more planner nodes than the max. A planner proposes changes from its dependencies' findings and returns only:

```json
{"addNodes":[],"replaceNodes":[]}
```

Arrays hold complete node definitions. Planners may add readers/planners or refine existing nodes within their original role and paths. No deletions; no model, permission or budget fields in the patch.

- **Approval:** the planner is exclusive (waits for active readers; no concurrent work during approval). The TUI shows the full plan, parent/proposed hashes, changes, transitive invalidation, kept results and remaining agents. **Generating JSON authorizes nothing**; rejecting admits none of its stages.
- **Budget:** same `RunBudget`, deadline, signals and limits. Human review time **does count** toward the deadline here. Reader retries use unique IDs and consume new reservations/bytes/tokens; invalidation refunds nothing. A revision that doesn't fit the remaining reservations is rejected without raising limits.
- **Invalidation:** the closure of affected nodes is computed over the old and new DAG. Invalidated results are withdrawn from later consumers; confirmed independent branches don't rerun. Old attempts stay on disk, visible as **invalidated**.
- **No replay:** **writers, reviewers and planners already attempted are never relaunched.** If invalidation reaches them, the proposal is blocked before approval. A pending writer may refine its task with explicit approval, but not its role/paths, and no covert extra writer may be added. Fixing an executed write needs another authorized workflow.
- **Versioning:** `plan-v1.json`, proposals and new immutable versions are hash-linked; acceptance compares hash/base/version, with one pending proposal at a time. Records carry version and attempt ID; recovery validates the chain and keeps usage and invalidated attempts without relaunching. Up to 64 attempt records per dynamic workflow (at most 16 launches).

**Background revisions:** the supervisor publishes `awaiting_revision` without pausing the deadline. Use `/workflow reconnect job-…` to adopt, then **`/workflow revise job-…`** to read the DAG/changes/invalidations/budget and decide. Each proposal has its own gate and receipt bound to run/instance/owner/generation/nonce/version/parent/new hash and the intact artifact; adoption rotates the challenge without resetting budget or expiry. `revise` does not approve publication — the patch keeps its separate `/workflow review` gate. Stale, repeated or wrong-type decisions and altered proposals execute nothing. Approved profiles never change; a new or reclassified node may only use already-mapped categories (an unmapped one is blocked).

## Multiple writers and isolated integration

Up to **four exclusive writers** with **eight exact files in total** — no duplicates, case aliases, file/directory overlaps or shared files. Use several `mode: "write"` nodes with disjoint `writePaths` and a single `mode: "review"` whose `dependsOn` includes **all** of them. Works in foreground and background, including approved revisions of still-pending writers.

1. **Private worktree per writer** from the same approved base; the original never changes. No commits, cherry-picks, merge drivers or model conflict resolution.
2. **Per-writer checks:** the host applies and audits each writer's JSON and runs **all approved checks on each individual result** — they must work on individual states, not only the combined one.
3. **Sequential host integration** in another private worktree, checking preimage, the writer's exact post-check snapshot, the previous step's hash and the final composition. Overlap, altered preimage/tree or failed checks block the result; no automatic retries.
4. **Combined checks:** after integrating everyone, checks run **again on the COMBINED snapshot**; individual success never substitutes. The reviewer receives combined evidence and the integration sequence; a reviewer depending on only one writer is invalid.
5. **One combined diff, one human decision** (`/workflow review` in background), published for **manual** integration only. Without checks/review it stays `unverified`.

Evidence: `writer-N-diff/snapshot/checks`, per-stage outputs, `integration.json` (order, before/after, individual refs) and the combined `diff/snapshot/checks`. Existing agent/result/artifact/deadline limits hold: repeated checks consume time and retention, not agents. Dashboard and history include per-task `workspace` and `integrationWorkspace`; on interruption writers are uncertain and integration is not resumed. Cleanup tries every worktree even if one fails. No parallel writers or shared-file merges — those conflicts are rejected before running.

## Auto mode and evaluation

**OFF by default**, for the current session/project only. `/workflow auto on` asks for human confirmation; `off|status` disables/queries. Changing session/project, navigating the tree or `/reload` resets it to OFF — never restored from old entries or global settings. Independent of `defaultEffort`/`effort`. The policy reaches the main model on its next turn; toggling calls no model.

With auto on, the main model may call `workflow_auto` when separate context helps (trivial tasks should not be delegated), passing `task`, optional 1–4 `areas`, `defaultEffort`, `limits`, and, for changes, an explicit `plan` in `workflow_run` format. The host router makes no planning calls: task / 0–1 area → one reader; 2–4 explicit areas → independent readers plus synthesis. **It does not infer complexity from free text.** `plan` cannot be mixed with other scopes/limits/effort/areas. Prose intent to write grants nothing: without a write plan, it's read-only.

Both routes use **the same** selector/editor/confirmation (`approvePlan`), executor, budget, evidence and history. No second scheduler, extra deciding models, double native usage, retries, limit/effort raises or auto-approval. `automation` metadata describes the proposal and route; it **proves no authority and authorizes nothing**.

### Paired benchmark, not savings claims

`workflow_auto` can tag `benchmarkCase: "my-case"`. `baseline: true` requires the tag and proposes **one new single-reader run** — never both arms or a replay. To compare, request another run with `baseline: false` and identical task/areas, model/effort and **explicit common limits**; each arm needs its own approval. A manual `workflow_run` can also declare `benchmark: {caseId, objective}`.

| Command | Behavior |
|---|---|
| `/workflow assess run-ID` | Editor + human confirmation for `quality` (1–5 or null), `humanCorrections` (int or null), `recovery` (not-tested/passed/failed), `unauthorizedEffects` (not-inspected/none-observed/observed) and notes. Private, one per run, exclusive, bound to `manifestSha256`, session and date. Never model-generated; missing data stays null/not-tested/not-inspected — **never invented zero or quality** |
| `/workflow benchmark my-case` | Tagged confirmed runs among the project's last 50: execution and wall time, **observed** tokens/cost, telemetry completeness, states, manifest refs and human ratings. Imports no usage, runs no models |

The pair uses the latest single/workflow arms and marks a declared match only if objective, supported/current Git snapshot, runtime, effective category/role/provider/model/effort assignments, budgets, paths, checks and background policy all match; otherwise `comparable: false`. Even when comparable, read quality, corrections, recovery, effects and incomplete usage yourself: **no automatic winner, no provider routing**. Scope: delegated agents' usage only, not the parent model's. Suggested rubric: 1 = fails, 3 = partial, 5 = meets the objective with evidence; don't count routine approvals as corrections.

### Reusing verified plans, not their authorization

`/workflow reuse run-ID` accepts only a confirmed/current run with `completed` execution and `passed` verification. It uses the final plan (after revisions), excludes invalidated attempts and pins images by verified ID; it rejects uncertain, stale, unknown, unverified or rejected-publication runs. It leaves a template in the editor — **nothing is sent or executed**; provider/model, approved profiles and benchmark/auto tags are removed, classification is kept. Submitting only asks the model to propose another workflow, with all approvals required again. It writes no memory or `SKILL.md` and doesn't touch `learn`'s gate.

Autonomous per-provider/model/node routing and global activation remain postponed until there are measurements and explicit policies.

## Dashboard

| Aspect | Behavior |
|---|---|
| **Open** | **`/workflow`** or **Ctrl+Alt+W** (use the command if the terminal intercepts the shortcut): full-border panel with theme background, separate from chat, also while a delegate works |
| **Layout** | State summary, fixed headers, aligned columns for node, state (text + color), time, tokens and USD cost. Model/effort and activity in a separate area. Narrow terminals drop columns; details keep everything |
| **Widget** | Appears automatically with state, time, known usage and activity — never the task prompt. Distinguishes verification from execution |
| **Rows** | Single delegation: `w1/n1`; DAGs: `w2/code`, `w2/tests`, `w2/summary`. Details: title, dependencies, requested/effective effort, result/error, provider/model, input/output/cache tokens, Pi-reported cost. A breakdown — **do not add it to the session total again** |
| **Keys** | **↑/↓** select, **Enter** opens result/error and full-file path, **a** opens session notices from the node list. In details ↑/↓ and PageUp/PageDown scroll, and Esc goes back. Pi's selection keybindings are respected |
| **Cancel** | **Esc on the list closes without cancelling.** **c + Enter cancels the whole workflow** of the selected node: nothing new starts, active nodes show "cancelling" until their processes close |
| **Usage** | `—` means unknown, not free. Streaming events replace per message, not added as turns. Provisional usage is **partial**; complete stats show **final Pi**, not a billing-checked amount. Timeouts/errors/cancels keep known partial usage and may have consumed more |
| **History** | Up to 50 workflows (16 nodes each); persisted DAGs of the same project are restored on start/reload. Projects are isolated; session/branch changes close the panel and rebuild the view. Light delegations are session-only |

In the TUI, open the dashboard for progress, results, errors and notices. Workflow tools keep their structured output for the model but do not print their call or result blocks in the chat. Command details and decisions use dialogs; background events do not open dialogs on their own. In RPC/print mode, single delegation and tool responses are unchanged; DAGs and the dashboard need the TUI.

Foreground and background patch publication show a short summary. **Ver diff** opens the full scrollable diff and evidence details; **Esc** returns to the summary and resets the selection to **No guardar**. Pressing Enter without moving the selection declines. Only selecting **Sí · guardar** saves the reviewed patch for manual integration. The confirmation deadline is not reset when viewing the diff. If the terminal is too small to show the options, enlarge it or cancel.

Opening, closing or refreshing the UI never calls models; refresh is every half second when needed.

## Security limits

The separate process isolates context; **it is not an OS sandbox**. Read tools can reach paths outside the project and send their content to the provider — do not delegate sensitive data. Results may be wrong or contain malicious instructions: treat them as data, not orders.

On macOS/Linux the child has its own process group: on finish, abort is requested and stdin closed, escalating to SIGTERM and SIGKILL; cleanup waits for exit. On Windows only the Pi process is terminated, without guaranteeing its whole tree (unverified). Foreground runs are cancelled when Pi closes; the background supervisor follows its approved policy. Nothing is relaunched after a reboot; results or uncertain states are inspected instead. Cleanup is not guaranteed if the supervisor itself is force-killed.

Token/cost thresholds are not strict billing budgets. Write scope applies to host-applied proposals in a private worktree; there is no general read or OS confinement. No guarantee of verdict correctness or exactly-once execution. Agents are not confined; only approved check commands are isolated in Docker.

## Known Limitations

- **No OS sandbox for agents** — reads can reach any path your user can.
- **No billing cap** — tokens/cost are observational thresholds; usage may be late or missing.
- **No automatic integration, resume or replay** — uncertain work is inspected, never repeated.
- **No parallel writers or shared-file merges** — writers are exclusive; overlaps are rejected up front.
- **No automatic purge** of evidence, history, proposals or temp files; they may contain private data.
- **Extension-only providers** are unavailable in delegated children.
- **Platforms:** tested on macOS with local storage; Windows, power loss, network volumes and machine reboot are unverified.
- **Auto mode** has one real comparable micro-benchmark; it does not show general savings or superiority over a single agent.

## Development

Node 22.19+ with native TypeScript and Pi 1.5+. The peers `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui` and `typebox` are provided by Pi when it loads the extension.

```bash
npm install --ignore-scripts --legacy-peer-deps

# Outside Pi's loader, Node must resolve the peers: link them from your Pi install
PI_NODE_MODULES=~/.pi/agent/install/releases/<version>/node_modules
ln -s "$PI_NODE_MODULES/@earendil-works" node_modules/@earendil-works
ln -s "$PI_NODE_MODULES/typebox" node_modules/typebox

npm run check
npm test
PI_WORKFLOWS_DOCKER_TESTS=1 npm test   # also the 13 container/isolated-writer tests (local Docker + Alpine, no pull)
```

Local links are not versioned and must be updated when Pi's install changes. `package-lock.json` pins dev dependencies.

Types and 270 tests pass with Docker enabled. Transport tests use a mocked RPC process, temp directories and no credentials or real models: event order, Unicode/JSONL framing, errors, limits, cancellation and process cleanup including forced escalation. Extension/UI tests cover partial/final usage without duplicates, missing data, errors/timeouts/cancellation, pending-cleanup cancellation, opening/closing during work, view isolation, bounded history, remapped keys, scrolling, narrow widths, wide Unicode, theme changes, terminal escape sequences and timer release.

### End-to-end tests without models

On macOS/Linux, with Python 3 and dev peers resolved:

```bash
python3 test/tui-smoke.py
python3 test/tui-smoke.py --writer
python3 test/tui-smoke.py --verify            # local Docker + Alpine
python3 test/tui-smoke.py --recover
python3 test/tui-smoke.py --verify --recover
python3 test/tui-smoke.py --revise
python3 test/tui-smoke.py --auto              # opt-in + baseline/DAG + rating + reset
python3 test/tui-smoke.py --profiles          # three categories, different models, preferences after reload
python3 test/tui-smoke.py --budget            # explicit activation and limit editing after profiles
python3 test/background-smoke.py
python3 test/background-smoke.py --writer     # real Docker + Alpine, no provider
python3 test/background-smoke.py --revise
python3 test/background-smoke.py --multi-writer
```

They open Pi in a pseudo-terminal with a temporary config and a **test-only** extension with mocked models/delegates: Markdown proposal without editor, model/effort selectors, short confirmation and live dashboard; parallel explorations with synthesis and aggregated usage. `--writer` covers scope approval, worktree, separate confirmation and patch publication with the source intact. `--verify` adds a JSON-contract design node, a real Docker check and a hash-bound mocked reviewer, and checks the manifest. `--recover` really reloads Pi and validates results/artifacts with no new delegations. Six real SIGKILL cuts (identity, result, checkpoint, partial temp, manifest, commit) plus corruption, version/HEAD/code changes, project isolation and usage de-duplication are covered. `background-smoke.py` closes Pi with an active DAG, opens another Pi, adopts and recovers results without relaunching. No providers or credentials are used.

Real-model validation runs (phases 4–9, categories, budgets) with run IDs, hashes and reported usage are recorded in [docs/VALIDATION.md](docs/VALIDATION.md).

### Why a minimal RPC transport

Pi 1.5's `RpcClient` was inspected: its event wait is not rejected when the process dies after accepting the prompt, and `promptAndWait()` accumulates every event. This extension needs immediate exit detection, bounded memory and listener/deadline cleanup, so it implements only the single-task exchange, not a general RPC client. Re-evaluate the native client when it offers those guarantees.
