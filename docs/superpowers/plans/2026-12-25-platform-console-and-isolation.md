# Platform console and database isolation hardening

Requested directly on 2026-12-25. It is not a delivery-ledger milestone, and `docs/engineering/delivery-order.json` is unchanged.

## Decisions

- **Separate operator realm.** Own cookie (`Path=/api/platform`), own session table, one-hour sessions, password plus authenticator. An operator is a member of no workspace; the database functions refuse one who is.
- **Metadata only.** The console reaches workspaces through two `SECURITY DEFINER` functions that return name, status, member count, module codes and creation date, and change status. It has no route to business data.
- **Operators are made from the command line** with the migration credential. The web's database role cannot write the operator table. This does not cover a leaked control credential, which can still write identities and sessions.
- **Workspace creation stays in `provision:tenant`**, because it needs the owner database credential that the web must not hold.
- **Start-up check reads the catalog**, not just the known table list: it refuses a tenant or control role that can reach a relation or definer function not on its list, in any non-system schema, or that is a member of any role.

## Not built

| Item | Why |
| --- | --- |
| Privacy access, correction and erasure requests | Erasure conflicts with financial record retention; the retention rule is a legal decision (milestone W04) |
| Workspace closure, export and deletion | Same retention decision |
| Plan limits and module entitlements set by an operator | Not requested as a product rule |
| Operator password or authenticator reset | Revoke and grant a new address for now |
| Console paging and search | Add when the list needs it |

## Still to verify before deploy

See "Platform operators and the platform console" in `docs/operations/WIMBLO-CRM-RUNBOOK.md`: live role memberships, pooled connection host, role provisioning after migration.

This is not a compliance certification. SOC 2 or ISO 27001 attestation, data processing agreements, a penetration test and an access review process are organisational work that code does not supply.
