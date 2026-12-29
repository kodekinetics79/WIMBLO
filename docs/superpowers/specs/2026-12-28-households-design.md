# Households, first version

Status: written 2026-12-28. Package F2 of `docs/engineering/product-roadmap-2026-12-25.md` (households only; matching gifts, donor-advised funds and tributes are separate). Needs schema 97.

## Intent

People who give as a family get one joint greeting and one correct total. Staff open a person, put them in a household, add the others, and see the household's giving with every gift counted once.

## Decisions

- **New tables, not a relationship.** Relationship links have no household type. They join two people, so they cannot hold a shared name and greeting or promise that a person is in only one household. `crm_households` holds the name, joint greeting and version. `crm_household_members` holds who joined and left, and when.
- **Core owns households**, so they work without Fundraising. The totals need Fundraising and its read access.
- **One current household per person.** A partial unique index covers one record. The row guard covers every record merged into the same person. Writes and merges already queue at the tenant's write gate, so two at once cannot both pass.
- **People only.** An organization, an inactive record, a merged-away record or an undone import cannot join. A deceased person can stay or be added, because their gifts are part of the family's history. The card then asks staff to check the greeting.
- **Nothing is deleted.** Leaving sets an end date on the row. A household that nobody is in has ended: it cannot be edited or joined, and its rows stay as history.
- **The gift does not change.** Each gift keeps its one legal donor, and receipts and statements stay in that donor's name. The household total is a view: posted gifts in the base currency whose donor is a current member, fees left out, in-kind apart from cash. These are the giving summary's own filter and rules. Recognition credit is never read, so a spouse's soft credit cannot count a gift twice.
- **Totals follow the people who are in it now**, for their whole giving history. A person who joins brings earlier gifts; a person who leaves takes theirs along.
- **Merging people.** Rows stay on the record they were written for and are read through the merge group.
  - Both in the same household: the merge is allowed and the person is listed and counted once.
  - Only one in a household: the merge is allowed and the current record is in that household.
  - Two different households: the merge is blocked (`HOUSEHOLD_CONFLICT`) until staff remove one of them. The system does not guess.
  - Removing a merged person ends the open rows of all their records.
- **Undoing an import** is refused for a person with household history, as it is for a contact hold.
- **Access.** Owner, administrator and staff change households, with CSRF and a recent sign-in. Viewers read. Every change is audited with IDs only, never names.
- **Retry.** The browser chooses the household ID, so sending the same creation again gives the same household. Every other change names the version it saw.

## Failure cases

| Case | What happens |
| --- | --- |
| Person is already in a household | Refused with the reason. Nobody is moved silently. |
| Two staff change the same household | The second is told to reload. Their text stays. |
| Fundraising is off, paused or not set up | The household still works. No totals are shown, or the card says setup is not finished. |
| Record was merged away | Read only. It shows the current record's household. |

## Left out

A household list page, moving a person in one step, year-by-year totals, household mail merge, and use of the greeting in receipts. To add someone to an existing household, staff open a person who is already in it.

## Schema order

97 follows 96 (accounting export). The migration list must have no gaps, so this branch must contain 96 to run and can merge only after it.
