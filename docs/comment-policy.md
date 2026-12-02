# Code comments

Adapted from Cursor's [no-comments skill](https://github.com/cursor/plugins/tree/main/pstack/skills/no-comments) and [Comment Sicko reviewer](https://github.com/cursor/plugins/blob/main/pstack/agents/comment-sicko.md). Apply the principles, not Cursor-specific commands.

## Default: make the code explain itself

- Remove narration, decorative banners, commented-out code, and explanations of workarounds. If the surprise is in our own code, fix it at the source: simplify, rename, extract, or make the contract explicit in a type. Do not trade a long explanation for a shorter excuse or add a guard that hides the cause.
- Keep legal notices, public API contracts, and short explanations of verified external constraints the code cannot express. Link the relevant issue, RFC, or specification when it explains why. Preserve required directives and comments mandated by higher-priority instructions.
- Audit lint and TypeScript suppressions in scope. Identify the rule and what it protects. Fix suppressed correctness or safety issues; keep a narrow, justified style/tooling exception or an intentional negative type test only when the code makes that purpose clear.

## Review strategy

1. Review the requested files or diff, not the entire repository. For a substantial or disputed cleanup, ask an independent reviewer with clean context to flag comments and name the exact symbols that need reshaping. The reviewer proposes, not edits application code.
2. Before deleting or keeping a warning such as `do not remove`, trace the live code and call sites. Prefer a type, runtime validation, regression test, or CI check that enforces the constraint. Do not discard a real safety constraint: retain the warning and report the gap until enforcement is in scope and verified.
3. Apply the smallest in-scope fix and verify behavior. Report what was removed or reshaped, why any exceptions remain, and which constraints are still unenforced. Do not use a comment review to widen scope or weaken project safeguards.
