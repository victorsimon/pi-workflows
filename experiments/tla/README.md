# Assisted campaign closure: TLA+ experiment

This standalone model checks the local campaign ledger with two operators and at most two iterations. Two iterations are enough to exercise the boundary between closing one iteration and opening another. It is not a model of the whole methodology or a runtime dependency.

## Run the campaign protocol check

From `pi-workflows` (requires Java, curl and `shasum`):

```sh
sh experiments/tla/check.sh
node --test test/campaign.test.ts
```

The script downloads TLC 1.7.4 into a temporary directory, verifies the pinned SHA-256, and checks both the normal model and a generated config with the revision guard disabled. It succeeds only if the latter exits with the expected `RevisionBound` counterexample; a download, parse, or unrelated invariant failure is not a pass. The TypeScript regression also checks that the second `open` confirmation from the same ledger revision is rejected.

## Results

- Normal model: TLC exhausted the state space: **16,525 distinct states**, depth 34, no invariant violations.
- Negative control: TLC reported a `RevisionBound` violation. Alice and Bob both propose `open` at revision 0. Alice publishes first. Without the guard, Bob can publish the stale `open`, leaving two consecutive `open` events. This is a counterexample in the modified model, **not** a reproduced TypeScript bug.

## What the model checks

- Committed events bind to the exact preceding ledger revision and obey `open → link → close`. No new iteration opens before its predecessor closes, and no more than N close.
- Operators can discard a proposal, confirmation or staged write before publication. Publication requires the confirmed-and-staged path; stale confirmation cannot publish against a newer revision.
- Readers cannot prepare against the transient two-link state. A process interruption after publication but before staging-link removal leaves the model stopped at an uncertain outcome, with no autonomous replay. Manual reconciliation is not modeled.

`Propose`, `Advance` and `Publish` abstract the command confirmation, revalidation in `src/campaign.ts` (`Campaign.append`) and exclusive event creation (`writeOnce`). The modeled revision guard represents the **combined effect** of revalidation and the exclusive event filename; turning it off does not correspond to removing just one TypeScript line. `RemoveStagingLink` models the transition out of the transient state; the model does not simulate power loss, directory fsync persistence or filesystem behavior. `Allowed` abstracts phase checks in `apply` and treats external evidence and Git checks as already satisfied. Deadlock checking is disabled deliberately: terminal, cancelled and uncertain runs need not progress. No liveness, timestamps, GitHub behavior or TypeScript-to-model equivalence is verified.

`test/campaign.test.ts` covers the exact stale `open` scenario, concurrent appends and interrupted staging. The model check complements, but does not replace, those tests.
