# Donor retention report

Fundraising, tab "Retention" (`GET /api/fundraising/retention?basis=calendar|fiscal&year=2025&limit=25&offset=0`). It compares a chosen year with the year before. Any fundraising read role (owner, admin, staff, viewer) may read it when the fundraising and core modules allow reads, so a suspended pack can still read it.

## Groups

| Group | Gave in the chosen year | Gave the year before | Gave earlier |
| --- | --- | --- | --- |
| Retained | yes | yes | either |
| Reactivated | yes | no | yes |
| New | yes | no | no |
| Lapsed | no | yes | either |

Retention rate = retained / (retained + lapsed), to one decimal place. When nobody gave the year before there is no rate. Each group shows both years' giving. The lapsed list is ordered by the year before's total (cash plus in-kind), largest first, with the last gift date in that year.

## Edge cases

The report uses the giving summary's own filter and merge SQL (`GIFT_FILTER`, `PEOPLE` in `fundraisingSummary.js`).

- **Voided and fully refunded gifts** do not count. A part-refunded gift counts at what remains, in the year of the original gift, whatever the refund date. So a later refund can change an earlier year.
- **Fee payments** are excluded. **In-kind gifts** make someone a donor and are shown apart from cash.
- **Credit** goes to the legal donor on the gift. Soft, memorial and other recognition credit is ignored.
- **Merged people** count once, as the surviving record, across all their earlier gifts.
- **Currency**: only gifts in the workspace's base currency; one base currency per workspace.
- **Year**: calendar year, or fiscal year labelled by its start. Fiscal uses the workspace's start month and any reviewed fiscal-year assignment on a gift, as the giving summary does.
- **Time zone**: gift dates are plain calendar dates and are never shifted. The workspace time zone decides which year is current (the default, and the latest allowed). An unfinished year is flagged, because "lapsed" then means "not yet".
- **Later gifts**: gifts after the chosen year are ignored, so a past year reads as it stood at its end, apart from later corrections, voids, refunds and merges.
- **Anonymous gifts**: Wimblo has no anonymous gift flag; every gift names a donor record. If an organization books anonymous gifts to one placeholder record, that record counts as one donor and can appear as retained or lapsed.
- **New** means no earlier counted gift recorded in Wimblo. History that was never imported makes a returning donor look new.
- **The lapsed list is not a mailing list.** It does not filter by contact permission, deceased status or retired imports. Check the person's record before contacting them.
