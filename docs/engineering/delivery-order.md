# Wimblo delivery order and gate operation

The versioned `delivery-order.json` is the development control record for the nonprofit suite. It is ordered by priority among eligible milestones; dependency lists represent actual prerequisites. Read it with the modular SaaS design, applicable plan, and operations runbook. Keep the industry-neutral platform and optional tenant capability packs distinct.

## Developer entry point

```sh
npm run check:delivery-order
npm run check:delivery-order -- --start W01-donor-import
```

The first command validates the graph, milestone states and referenced evidence files, and identifies the next eligible milestone. The second fails if another milestone is active or a higher-priority eligible milestone must start first. For each new milestone write a reviewed implementation plan with roles, workflow states, schemas, contracts, pass/fail criteria, and required security/recovery evidence. Begin with failing tests, then build testable end-to-end slices. Add the plan reference before marking in progress.

| Recorded state | Required evidence file keys | Prerequisite state |
|---|---|---|
| planned | None | May remain incomplete |
| in-progress | plan | local-verified |
| local-verified | plan, local | local-verified |
| integrated | previous + integrated | integrated |
| accepted | previous + accepted | accepted |
| released | previous + released | released |

Each evidence key is a repository-relative file path. Record exact candidate/merge SHAs, environment, timestamp, commands/results, verified acceptance criteria, known gaps and approvals where applicable. Do not use a plan as proof of test, merge, acceptance or release. The checker validates recorded structure and paths; it cannot attest the content or remote system. Verify CI, actual merge, staging, live recovery and release facts independently.

Development can continue on an exact locally verified prerequisite candidate, but a dependent merge must wait until each prerequisite has integrated. Before requesting merge, run `npm run check:delivery-order -- --merge <id>` and verify actual current candidate CI and reviews; only mark integrated **after** merge. Before release, run `npm run check:delivery-order -- --release <id>` and verify operational approvals, staging acceptance and the required released prerequisites. Update states after the observed events (and sequentially for dependency-ordered bundled releases). A PR, test count, or demo is never sufficient acceptance.

Default to one active milestone. Explicitly authorized parallel slices inside it may proceed with separated responsibilities, an agreed contract and no conflicting writes. Independent milestone reprioritization needs a reviewed ledger change; do not edit states to bypass gates. Release-critical blockers stay visible; optional improvements do not justify declaring dependent work done.

**Recorded exception, 2026-12-25.** On the owner's instruction, the small slices without database changes listed in `w03-parallel-build-plan-2026-12-25.md` may be built and merged beside W03, although some belong to later milestones. Each still needs its own review and all four CI jobs. No milestone state, dependency or acceptance rule changes, and the exception covers only the slices listed there.

**Person merge added, 2026-12-25.** `C1-person-merge` sits between W03 and W04, and W04 now depends on it, because roadmap decision 12 puts merge before consent: consent and erasure must follow a merged person, and each new reference to a person blocks more merges. It depends on W01 and on W03, whose statements and receipts a merge must leave unchanged. Its rules come from `designs/merge-and-person-page-design-2026-12-25.md`.

## Starting point

On December 17, 2026 the integrated-code candidate for W00 was verified locally (see the completion evidence file); it was not merged or customer accepted. W01 donor/organization import is the next eligible **development** milestone, conditional on using its exact prerequisite candidate. The production-release gate remains held. The ledger is intentionally updated only as real evidence changes.

The optional industry-neutral sales and intelligence packs in the earlier product design are not promised by this nonprofit-focused ledger; expand it through a reviewed scope decision if those packs are advertised.

### First gate review

The initial W00 review candidate's GitHub Actions run 18 (commit `4472983e9d8cbba7c3ed2c00671141cc1f929c72`) passed the application, production PostgreSQL boundary and foundation checks, but the legacy PostgreSQL harness reported 84/85 passing (one failing DDL test). Object-store backup/restore steps were skipped as a result. The per-file failure text was not in the remote log. A locally reproduced non-C/glibc locale fixture mismatch is a plausible cause: the harness parity test explicitly requires a locale that sorts differently from byte order; the previous CI harness used Alpine/musl. This update configures the intended glibc/English UTF-8 service and prints failing test output for future diagnosis. Remote success requires a new CI run; do not call W00 integrated before CI and an actual merge.

Local re-verification of the follow-up passed all 85 PostgreSQL harness cases on disposable PostgreSQL 17.12 using the explicit English UTF-8 locale, as well as all 15 delivery-order and CI-wiring cases and the test-discipline gate. This supports the environment correction but does not prove the hosted CI run will pass.


## Reconciliation checkpoint — 23 December 2026

Recovered this dependency graph, gate implementation, tests and original evidence from commit `7b34008` after they were missing from the advanced development checkout. The historical December 17 ledger marked W00 local-verified and W01 in progress; that evidence belongs to the historical candidate, which is not an ancestor of the current local merge `48e01e7`. The graph and acceptance criteria are unchanged. In this ledger W00 is the active reconciliation milestone and W01 is planned until the current candidate's prerequisites are independently verified; this is a release-evidence reset, not a removal of existing functionality or historical test results. See the retained historical plan and review. No milestone is claimed integrated, accepted or released. Sales and Intelligence remain locally available but require a reviewed scope ledger amendment, not invented completion states. The reconciliation is local only; no hosted CI or deployment activity is authorized.

The CLI is an explicit operator-run local admission gate, not a hosted job. Its structural rules are independently tested by the normal application suite. The existing CI configuration is unchanged; no hosted activity is authorized by these checks.
