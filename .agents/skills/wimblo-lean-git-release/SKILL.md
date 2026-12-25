---
name: wimblo-lean-git-release
description: Audit Wimblo repository payload and prepare revision-bound release evidence while preserving unrelated work. Use for lean Git checks, release preparation, or reconciling local checks with CI and deployment status.
---

# Lean Git release

No skill guarantees feature completeness. Only observed, revision-bound implementation and acceptance evidence supports a completion claim.

Start with `git status --short`, branch/HEAD, staged and unstaged diffs, and worktree inventory. Keep explicit file ownership and preserve others' changes. Preserve unfinished events, membership and payments worktrees; do not prune, reset, delete or merge them as payload cleanup. Honor no-commit/no-push requests even when an implementation plan says to commit. Continue authorized preparation without repeated confirmation; perform publishing, merge or deployment only within the user's authorization. Route generic branch/worktree mechanics through [installed Superpowers](../../../docs/engineering/skill-routing.md).

## Payload and source checks

- Run `node scripts/check-repository-payload.mjs` and inspect [its implementation](../../../scripts/check-repository-payload.mjs) plus [.gitignore](../../../.gitignore). The tracked-file gate is a baseline, not a secret scanner or full history budget.
- Inspect tracked, staged and untracked candidate files. Exclude dependency/build output, database/WAL/SHM files, dumps, environment secrets, screenshots/traces, worktrees and tool caches at any depth. Ignored files can still be force-added; inspect the proposed index explicitly. Keep necessary source assets small and justified rather than deleting legitimate assets indiscriminately.
- Review `git diff --cached --stat`, `git diff --cached --check` and the staged patch before an authorized commit; stage only owned files/hunks, never blanket-add a dirty checkout. The gate checks index modes and blob sizes, rejects symlinks, and does not follow working-tree targets. Review sanitized environment template contents separately; their allowed filenames do not prove they contain no secrets.
- Measure tracked source bytes, largest files, HEAD tree blob bytes and `git count-objects -v`. Separate working-tree payload from historical object storage and actual clone transfer; these measurements do not establish network clone cost. Report oversized/history findings without destructive cleanup or history rewrites.
- Keep local project skills compact. Link maintained plugin workflows; do not vendor Superpowers, Daybreak or their caches. Store sanitized release artifacts outside Git in an already approved location; do not upload secrets or customer data.

## Candidate and release evidence

Read [CI](../../../.github/workflows/ci.yml) and [package scripts](../../../package.json) to select required checks, then confirm what each executes. Consult the [read-only audit](../../../docs/engineering/skill-routing.md#read-only-audit) for known gaps and the [real-data acceptance skill](../wimblo-real-data-acceptance/SKILL.md) for browser proof. Do not infer missing integration coverage from a green aggregate command.

For local dirty-tree checks, record HEAD and a reproducible digest of owned changes, including untracked additions; do not label them exact-commit certification. Before release, verify a clean isolated candidate, run required gates, and bind CI results to that revision. Re-run affected checks after fixes. After an authorized merge/deployment, verify the resulting commit and deployed artifact provenance plus live acceptance; HTTP 200 alone is insufficient.

Return changed files, check results, payload measurements and open blockers. Track implementation, local verification, CI, merge, deployment and customer acceptance separately. A dirty shared checkout may still yield useful local evidence; it does not authorize resetting someone else's work to obtain a clean release candidate.
