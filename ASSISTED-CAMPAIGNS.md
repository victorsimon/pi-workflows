# Assisted campaigns: up to N sequential iterations

Implemented local feature. **Not autonomous execution.** Reload Pi with `/reload` after installing this change.

The campaign ledger records human-paced progress. It does not launch agents or checks, integrate patches, create PRs, merge, call GitHub, use credentials or answer approval dialogs. Each `workflow_run` still needs its ordinary human plan, profile, budget and publication approvals. Human-controlled Git/forge operations happen outside the campaign commands.

## Commands

All commands run only in the owner Pi TUI, not through model-callable tools, RPC, print mode or a background supervisor.

```text
/workflow campaign new N
/workflow campaign list
/workflow campaign status CAMPAIGN_ID
/workflow campaign open CAMPAIGN_ID
/workflow campaign link CAMPAIGN_ID run-TIMESTAMP-UUID
/workflow campaign close CAMPAIGN_ID
/workflow campaign finish CAMPAIGN_ID
/workflow campaign stop CAMPAIGN_ID
```

To skip the JSON editor, append `--from FILE` to `new`, `open`, `link`, `close`, `finish`, or `stop`:

```text
/workflow campaign new 1 --from ../campaign.json
/workflow campaign open CAMPAIGN_ID --from ../open.json
```

Use the same JSON fields as the corresponding editor form. The file is the last argument; use its literal absolute path or a path relative to the Pi working directory, with spaces allowed and no shell quoting. Imports require a regular UTF-8 file of at most 256 KiB and validate the same schemas as the editor. Pi shows a readable summary of the parsed data and still requires explicit human confirmation. The confirmed data is not re-read from the file. The file cannot start or approve a workflow. Omit `--from` to use the editor.

`N` is a positive safe integer, not a hardcoded ten. It limits closed iterations. `finish` ends early when no substantive topic fits; it never creates filler iterations. A separate technical storage limit stops ledger growth at 10,000 events. Active campaigns may be inspected after reload, but never execute or advance automatically.

## Create a campaign

The `new N` form contains:

- `intent`: a reference to the project's intent and the criteria for substantive topics.
- `forgeRepository`: the GitHub `owner/repository` whose PR and CI URLs will be recorded.
- `targetBranch`: the currently checked-out local target branch.
- `allowedPaths`: 1–8 exact write paths, using the existing writer restrictions.
- `acceptancePaths`: a subset of those paths where post-merge acceptance CI may change files; use an empty array if no such changes are allowed.
- `requiredChecks`: identifiers for every project verification, including checks outside the offline container runner.
- `deadline`: an absolute Unix timestamp in milliseconds.

Review the scope and confirm. The host requires a clean, supported Git repository and records its root, starting commit and controller identity. The document grants no execution or publication authority. No credentials belong in these forms.

For m, include draft, glossary, changelog, NEXT and necessary tool/test paths within the eight-path bound. Include draft/glossary in `acceptancePaths` to allow the proposal-marker cleanup. Include all four verification families in `requiredChecks`; do not list only tests. The campaign does not relax protected paths to accommodate a topic.

## One iteration

1. Run the project's entry checks yourself. Use `open` to record one topic, its purpose, exact files and each passing check's actual result. The source must still be clean on the expected accepted base.
2. Request an ordinary scoped `workflow_run`. Approve its plan/profiles/checks/limits normally. It must include writers, declared container checks, an independent reviewer depending on every writer, complete evidence delivery, and accepted manual patch publication. The campaign never supplies those approvals.
3. Run the complete candidate verification set twice in the isolated candidate workspace or a separate worktree, keeping the source target branch clean at its base. Before applying the patch to the source branch, use `link` with the durable run ID. Record both result sets in the form. Every declared check must appear exactly once in each set and the result strings must match. This is a human attestation, not a second host-run container check.
4. The host validates the sealed run, current local freshness, matching base/root/topic paths, complete successful nodes, pinned checks, passing independent review and ready-for-manual-integration patch. It records the immutable manifest, patch and full-snapshot hashes. It refuses failed, unverified, stale or declined runs.
5. Manually integrate/publish the exact reviewed patch, create and review the PR, merge it, and inspect acceptance CI. Manually fetch/pull the resulting commits into the local target branch. No Git write or network action is performed by the campaign.
6. Run the project's acceptance checks twice on the final accepted commit. Use `close` to record the PR head, merge commit, CI URL/workflow, actual CI checkout and the two result sets. Confirm the human attestation.

The host independently checks local Git facts at closure: the base is an ancestor of the reviewed head and merge, the reviewed head's file contents/modes match the sealed full snapshot (independent of Git diff formatting or abbreviated object IDs), the merge tree matches the reviewed head, and the accepted local HEAD descends from the merge. Post-merge changes must lie in `acceptancePaths`; the whole change must stay inside the topic/acceptance scope. Missing local objects require a manual fetch; no lazy network fetch is allowed.

For `pull_request_target`, the API's workflow `headSha` may be the PR head, not the commit actually checked out. Record the actual merge checkout in `checkedOutCommit`; it must equal `merge`.

A closed iteration advances the expected base to the local accepted HEAD. Another iteration cannot open until the previous one closes. After N closures the campaign completes; otherwise the next `open` still requires a fresh human action and entry checks.

## Evidence versus attestations

**Host-validated locally:** supported clean Git snapshots, sealed workflow evidence and its hashes, ordinary host check/review metadata, local ancestry, sealed patch integrity, full-snapshot identity, merge-tree identity and changed-path scope.

**Human-attested, not forge-verified:** entry checks; repeated full candidate/acceptance checks; the correspondence of local commits to the remote PR; actual merge/CI execution and success; the meaning of allowed acceptance changes. The host does not establish that an allowlisted post-merge edit is semantically harmless. The human must inspect it.

Forms and status views explicitly retain this distinction. Check result strings can contain counts/completeness and evidence references; record normalized verification results, not elapsed time or per-invocation model cost. For m, cached-judgement reproducibility is not fresh-model stability.

The ledger is not an unattended monitor of every workflow or remote operation. On a failed check, failed review or uncertain remote effect, do not link another run or continue silently: use `stop` and investigate. No automatic retry, replay or reconciliation occurs. Independent review of the remote PR head remains a human responsibility if the PR differs from the previously reviewed candidate.

## Stopping, storage and limits

- `finish`: only between iterations; records why no more substantive topics fit.
- `stop`: records `cancelled`, `failed` or `uncertain` with a reason. It stops the ledger only; cancel any active workflow separately through its existing dashboard/control.
- Terminal campaigns have no resume command. Further work needs a new campaign. Expiry or controller-version changes block normal mutations, but permit an explicit stop.
- Declining a dialog or changing session/project before recording saves no attestation. Concurrent ledger updates use exclusive event creation and reject stale confirmations.
- Private campaign data lives under the workflow history root, at `campaigns/<canonical-project-hash>/<campaign-id>/`. Authorizations and hash-chained, individually sealed events are written once. Complete bytes are staged and fsynced before exclusive publication; a failed write does not publish truncated final entries. Event timestamps never move backwards. Corrupt entries and unsafe permissions fail closed; nothing is replayed after reload.
- A concurrent read during the brief exclusive-publication window may fail because the final file temporarily has two hardlinks. Wait for the recording command to finish before diagnosing persistent corruption. If a ledger remains unreadable, normal `status`/`stop` cannot restore it; `list` reports the failure. Preserve/archive it for manual investigation rather than edit or delete final events and retry. A crash may leave `.pending-*` staging files: unpublished staging files are ignored, but a crash between publication and staging removal can leave an extra hardlink that requires manual inspection/removal after confirming no controller is writing. Never infer that an uncertain operation did not happen.
- Hashes detect accidental corruption; they are not authentication against another process with the same OS user permissions. Original sealed run artifacts must be retained through closure. Early prototype ledgers lacking the required full-snapshot hash are rejected, not silently migrated; preserve them and authorize a fresh campaign if needed. A status view shows the ledger; closure revalidates the linked workflow evidence.
- Sequencing and run reuse checks apply per campaign and canonical working directory, not across all campaigns/subdirectories of a repository. Concurrent campaigns can count the same manually performed work twice; do not use them as a repository-wide scheduler or shared quota. Sessions are recorded for audit, not exclusive ownership; a later human TUI session may explicitly continue an active ledger.
- No campaign-wide usage accounting, remote API integration, automatic topic/model selection, automatic correction loop, automatic PR creation or automatic merge is implemented. Per-run technical/budget controls remain unchanged.

## Protocol change gate

Before accepting a change to the campaign state machine, approval binding, concurrent publication or recovery, run `sh experiments/tla/check.sh` and `node --test test/campaign.test.ts`. Review whether the model still matches the changed protocol; update it in the same change if needed. The normal model must pass, the disabled-revision control must fail with the expected counterexample, and the TypeScript regression must pass. This does not add a gate to unrelated methodology iterations or replace the existing checks.

`.github/workflows/campaign-protocol.yml` reports **Campaign protocol check** on every PR, running TLC only when its protocol paths change. Unrelated PRs report a successful skip instead of a missing check. Once the extension has a GitHub repository and the workflow is on its default branch, configure that check as required in the target branch rules. Until then the gate is local, not enforced by GitHub.

## Delivery validation

- `npm run check` passes.
- `PI_WORKFLOWS_DOCKER_TESTS=1 npm test` passes twice with identical totals: 296 passed, no failures, cancellations or skipped tests. Models in the test workflows are fixtures; Docker and local Git operations are real.
- Clean-context reviews w8 and w9 examined the implementation and corrections. Regression tests cover rename-based scope loss, full-snapshot identity against the actual `WriteWorkspace` implementation, in-scope unreviewed content, diff-format changes, locale-independent ordering, backwards clocks and sequential closure.
- Installed Pi successfully loads the extension and exposes the campaign command. A real RPC invocation produces the expected `extension_error` for the owner-TUI restriction, returns a handled command and starts no model. A complete campaign has been exercised through simulated TUI dialogs with real local Git and sealed fixture evidence, not through a live human TUI or GitHub campaign.

This assisted implementation is distinct from the future autonomous capability described in `AUTONOMOUS-ITERATIONS.md`.
