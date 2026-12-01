# Proposal: bounded autonomous iteration campaigns

Status: autonomous design proposal; not implemented or executable authorization. A separate human-paced ledger is implemented and documented in [ASSISTED-CAMPAIGNS.md](ASSISTED-CAMPAIGNS.md); it does not implement unattended execution or approvals.

## Goal

After one explicit human authorization, conduct up to **N sequential iterations**. Each iteration addresses one substantive topic, creates a pull request, obtains an independent clean-context review, passes all required verification gates, merges only its verified proposal, and waits for successful acceptance CI before another iteration starts.

N is a positive safe integer supplied at authorization, not a hardcoded ten. It is a ceiling, not a quota: stop early when no substantive topic fits the authorized intent and scope. Ten is the proposed first experiment, not a product limit.

A campaign that asks the human to approve every iteration is an assisted campaign, not the autonomous capability requested here.

## Current status and authority boundary

The existing workflow tools require fresh human plan/profile approvals and an evidence-bound human publication decision. They do not implement a forge lifecycle or automatic integration. A campaign cannot currently inherit authority to bypass those requirements.

This document specifies a requested future capability. It grants no permission to implement or exercise unattended publication, change approval policies, or run N iterations. Its authorization-sensitive portions need an explicit policy and implementation review before they can become executable.

In particular, do not implement the feature by driving TUI dialogs, forging approval receipts, supplying an `approved` parameter, impersonating a human, or falling back to unreviewed direct pushes to the target branch. Existing `workflow_run`, `workflow_agent`, and `/workflow auto` behavior must remain unchanged.

## Initial human authorization

The human must review one immutable campaign document containing:

- Project intent and the topic-selection criteria, referenced rather than silently amended.
- Canonical local repository, exact forge repository identity, target branch and starting commit.
- N, campaign deadline, cumulative technical limits and per-iteration limits. Token/cost thresholds remain optional observational limits, not billing caps.
- Explicit allowed write paths and prohibited areas. Missing authority means stop, not broaden scope.
- Required checks, their execution environment, comparison rules and expected success criteria. Network-dependent semantic checks must be declared separately from offline Docker checks.
- Allowed provider/model/effort combinations and their reasoning categories, including the independent-review profile. An agent may select only within this explicitly authorized set; it cannot invent a model or effort or silently substitute one.
- The requested delegated operations: topic choice, profile selection, proposing changes, PR creation, applying reviewed corrections, and merge/acceptance handling. The eventual authorization mechanism must specify each operation separately.
- Forge authentication identity and allowed remote effects, without recording credentials.
- Cancellation, stopping and recovery rules.

Authorization must be recorded by the human through a trusted interface, never supplied by a model or inferred from project preferences, this document, a reconnect, or a PR description. The campaign record binds the exact document, implementation version and repository state.

Increasing N, changing allowed profiles, expanding paths, changing checks, raising limits or altering intent requires a new authorization. The campaign cannot modify its own controller, authorization policy, credential configuration or evidence store.

## Proposed execution protocol

```text
human_authorization
  -> entry_checks(k)
  -> choose_one_topic(k)
  -> isolated_change(k)
  -> repeated_final_checks(k)
  -> create_or_update_pr(k)
  -> independent_review_of_exact_pr_head(k)
  -> merge_verified_head(k)
  -> await_acceptance_ci(k)
  -> verify_accepted_state(k)
  -> record_closed_iteration(k)
  -> entry_checks(k+1), only if k < N

any failure, ambiguity, exhausted limit or cancellation -> stopped
no qualifying topic -> completed_early
N closed iterations -> completed
```

These are future states, not commands available today. Missing initial-authorization support must leave the feature disabled, not route execution around an existing human gate.

### Entry and topic selection

Before every iteration, run every verification defined for the project against the exact accepted base. The controller checks results, including referrals, escalations and incomplete items; an exit code alone is insufficient where a verifier's current contract is weaker.

The first base is the authorized starting commit. Later bases are the preceding iteration's verified post-CI accepted commit. A changed remote base, dirty source tree, altered controller or missing evidence stops the campaign.

The coordinator chooses one concrete, measurable topic grounded in an observed problem or an existing pending item. Record its purpose, exact files, acceptance criteria, reasoning categories and selected authorized profiles before writing. Never manufacture cosmetic iterations to reach N. Unrelated findings go into NEXT.md, not into the same change.

A failed starting verification prevents an ordinary iteration. A repair iteration requires explicit repair authority in the initial document; a failed base must never be labeled impeccable.

### Changes and verification

Reuse isolated snapshots, exact write scopes, sequential integration, complete dependency delivery and hash-bound check evidence where compatible. Reuse the existing scheduler rather than building a second scheduler merely to count iterations.

Follow the project's versioning, proposal metadata and changelog rules. For project m, each closed methodology iteration advances the draft version, records the change in CHANGELOG.md and updates NEXT.md. Changes remain proposals until the authorized merge and acceptance cleanup.

Run the full final verification set twice on the same candidate. Compare the declared semantic results and completeness, not incidental elapsed time or invocation cost. For m, recorded model judgements are reused under SLP.14; identical cached results establish reproducibility, not fresh-model stability.

No paid/network check may be silently skipped because the existing offline CheckRunner cannot execute it. Resolving this execution-boundary gap is an implementation prerequisite.

### PR and independent review

Create one PR per iteration against the authorized target branch. Read back the PR identity, head SHA and base before review. PR publication authority must be explicit; it cannot be inferred from local patch verification.

The reviewer runs in a new process without the coordinator's conversation history. It receives the intent, topic criteria, exact PR diff, relevant connected code and complete verification evidence. It must inspect the actual proposed head, not just trust a summary or the writer's assertion of success.

A review is evidence, not authority to widen scope or disable checks. A failed or inconclusive review stops the default campaign. A correction may proceed only when a finite correction allowance was explicitly authorized, it remains inside the topic/scope, and it does not replay an uncertain or forbidden workflow writer. Every changed candidate requires fresh verification and review; previous approval lapses when its bound head changes.

Do not require a different model merely to label a context independent. The process/context separation is mandatory; any additional model/provider-diversity requirement must be explicit in the initial authorization.

### Merge and acceptance CI

Track distinct identities:

- **B**: the accepted base used for this iteration.
- **H**: the final verified and independently reviewed PR head.
- **M**: the resulting merge commit.
- **A**: the accepted post-CI commit, which may equal M when no cleanup is needed.

Immediately before any future authorized merge, verify that the PR still has head H, the target still has base B, all required evidence is current, and the campaign is neither cancelled nor expired. Use a forge operation bound to the expected head; never use force push or a direct-main fallback to avoid PR acceptance controls.

After merging, inspect the actual merge result and CI execution. Do not assume a workflow run's `headSha` is M: for `pull_request_target`, the run may report the PR head while checking out M. Bind acceptance to the PR, event, actual checked-out merge commit, workflow identity and successful required jobs.

For m, the acceptance workflow may add a bot commit removing proposal metadata and the version-title label. Verify that A follows M and that its changes are exactly the allowed cleanup in the draft/glossary. Unexpected changes, intervening unrelated commits, missing runs or red CI stop the campaign.

Re-run the full acceptance verification set twice on A before closing the iteration. Persist the resulting evidence and only then allow iteration k+1 to start from A. Tests and mechanical measurement in the existing GitHub workflow alone do not replace m's semantic contradiction/redundancy checks.

The current CI has no structured campaign acceptance receipt. A future implementation needs a trustworthy way to establish these bindings; reading a generic latest-green result is insufficient.

## Durable evidence, cancellation and recovery

Keep an append-only, integrity-checked campaign ledger containing the authorization hash, N, iteration index, topic, profiles, B/H/M/A identities, check results, review evidence, remote intents/receipts, remaining limits and final outcome. Store no tokens, private keys or authentication payloads.

Journal a remote operation's intent before making it and retain its observed result. A timeout or crash after a push, PR request or merge can leave an uncertain outcome. Stop and reconcile through read-only inspection; never repeat the mutation automatically. A repository-verified merged PR is different from a successful local HTTP request.

A restart, reload or reconnect must not authorize execution, reset N/budgets, replay writers, repeat remote effects or resume an uncertain campaign. Cancellation prevents new effects and stops active local work where possible; it cannot undo an already completed merge. No automatic revert or branch deletion is implied.

The feature needs an auditable status view listing completed, failed and uncertain iterations with PR links and evidence, not merely a counter saying how many runs finished.

## Minimal acceptance tests

1. N=1 and N greater than ten both obey the same protocol; invalid N is rejected before execution.
2. N is a ceiling: no qualifying topic closes early without filler work.
3. Missing or tampered human authorization, unsupported delegated authority, or a model-authored approval cannot launch a campaign.
4. Profiles, scope, checks and cumulative limits cannot expand after authorization; unavailable profiles cause a stop without fallback.
5. A failed baseline, incomplete judgement or unresolved escalation prevents ordinary work.
6. Iteration k+1 cannot start before k has an accepted A and two passing acceptance runs.
7. A clean-context reviewer receives complete evidence for H; a changed head invalidates the review.
8. Scope-crossing corrections, exhausted allowances and uncertain writer replays are rejected.
9. Candidate-check results differing on repetition stop execution; cache reuse is labeled accurately.
10. Head/base changes before merge prevent mutation; an unauthorized direct-main fallback is impossible.
11. PR, M, actual CI checkout and A are bound correctly, including the pull_request_target head-SHA difference.
12. Metadata-only bot cleanup is allowed; an unrelated post-merge edit, missing CI or red CI stops the campaign.
13. Failures after each remote-intent boundary become uncertain and cannot replay automatically.
14. Cancellation, deadline and cumulative exhaustion prevent the next effect without deleting evidence.
15. Existing workflow tools retain their current human gates and defaults; loading this proposal enables nothing.

## Implementation decision still required

The requested unattended publication/merge capability is not available under the current workflow authorization contract. Before implementation, resolve that policy decision explicitly and review the threat model, authorization mechanism, remote-operation adapter, network-check boundary and acceptance receipt.

Do not substitute a human-paced ledger and claim that it fulfills autonomous N-iteration execution. Conversely, do not label a design document or successful read-only planning run as an implemented or verified autonomous campaign.

## Design evidence

Read-only workflow w6 completed architectural inspection and an independent design challenge. Its human-paced alternative was not adopted because it does not meet the autonomy goal. Its findings informed the explicit compatibility gaps and safety boundaries above. No implementation tests or GitHub effects were performed in this design phase.
