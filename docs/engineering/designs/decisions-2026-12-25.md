# Decisions across the W03, W04, W08, W09, W10 and W13 designs

These settle points where the two design files disagree or leave a gap. They override the design files.

1. **One contact-permission function.** W04 builds `checkContactPreferences(ctx, {purpose, channel, recipients})` in `server/production/contactPreferences.js`. It runs in the caller's transaction, takes at most 100 recipients, and returns one result per recipient in order. `effectivePreference` in the W04 design and `consent.check` in the W10 design are both this function. No decision means denied; an error means nothing is disclosed.
2. **Purposes.** W04 adds `volunteer_coordination` to marketing, fundraising and statements. W10 needs it for the volunteer contact check.
3. **Reasons.** Use the W04 precedence and reason names: address suppression, party hold, deceased, suppressed, withdrawn, unknown, granted. Contact changes and inactive people are extra denial reasons.
4. **Erasure and private free text.** Private case notes, suspension reasons, qualification reasons and attendance reasons can hold personal details, and their tables refuse edits. The erasure preview must list each of these that the person has. A person must review them before the request can complete. W04's marker scan must include every such table that exists when W04 is built, and each later table must extend the scan in its own slice.
5. **Database order.** One branch changes the schema at a time. After W02 (77): W03, then W04, then S1, S2, M1, M2, V1, V2, G1, G2. W08, W09 and W13 do not need W04 and may move ahead if W03 or W04 is held up. Numbers are taken at merge time, so the numbers in the design files are only examples.
6. **V0 (bounded volunteer lists) comes first in W10** because it needs no schema change. It follows the platform reliability branch, and closes the volunteer part of the unbounded-list security finding.

## Defaults used until an owner decides otherwise

| Setting | Default |
|---|---|
| Receipt wording and country | None, so no receipt can be issued |
| Retention periods | None, so nothing is erased by age |
| Service target clock while waiting on the customer | Keeps running |
| Membership grace period | 0 days, as today |
| Volunteer checks required for an opportunity | None |
| Accepting a grant result | Needs a second owner or admin |

## Added after the threat model

7. **Security findings.** F1, F2, F4 and F9 go to `fix/account-security-20261225`; F3 and F8 go to the platform branch. F5 (web and worker share every secret) and F6 (machine reads leave no record) are done before live payment keys. The threat model is `docs/security/threat-model-2026-12-25.md` on the platform branch.
8. **F7, one person can record a gift and issue its receipt.** Kept: a small organisation may have only one person. The audit trail records both steps. A two-person rule per organisation is a later option.
9. **Erasure also covers history.** Contact values are stored in `party_events`, and merge records hold full copies of a person. W04 must handle both: before slice W04-5 is built, choose between a narrow, audited redaction of personal fields inside those history rows and storing personal values separately from history. Proposed choice: narrow redaction, done only by the erasure function, leaving ids, versions, times and hashes, and recording that it happened. This replaces the W04 design's line that append-only events simply remain.
10. **Consent evidence.** W04 also stores how consent was given and which notice wording applied, beside purpose, source and date.
11. **Donor portal (W07).** Database rules must separate donors from each other, not only workspaces. F1, F2 and F3 must be merged first.

## Added after the module connections audit

Decisions 12 to 21 are in `docs/engineering/product-roadmap-2026-12-25.md`. Decision 12 changes the database order in decision 5: merge with history (C1) is built between W03 and W04.

## Added after the merge and person page design

22. **Cases on the person page** show only to owners and administrators. The Service module stays open to staff as today, so decision 19 is only partly met until a caseworker role exists. That role is designed with W13.
23. **Merge ships in two releases.** Merge-aware reads go first, the new merge last. It has no undo, and the screen says so. After the first new-style merge, the server must not go back past the first release.
24. **Merge conflicts** follow the design's block list. The most restrictive consent wins.
25. **Decision 16 is not yet true in code:** recognition is refused for someone inactive. C1 fixes this when it replaces that trigger.
26. **C1 starts after** W03 and the platform reliability branch are integrated. C2 needs no schema change, but starts only once W02 is closed and C1 and C2 have entries in the delivery order.
