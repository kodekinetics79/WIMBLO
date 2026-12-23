# Wimblo production fundraising integration and completion plan

**Goal:** Integrate and verify the existing production CRM and nonprofit fundraising pack without replacing tested architecture or activating external services.

**Architecture:** Preserve the modular Node 24/Express/React/PostgreSQL SaaS runtime and separate synthetic evaluator. Integrate the existing unmerged hardening/fundraising work into an isolated branch from main; resolve actual failures against disposable PostgreSQL 17. The existing design and pack contracts are the scope: `docs/superpowers/specs/2026-11-11-wimblo-modular-saas-design.md` and `docs/superpowers/plans/2026-12-11-fundraising-pack-v1.md`.

## Work and acceptance gates

- Integrate the unmerged `fix/audit-wave-1-fixes` branch, preserve the main deployment contract, and review the resulting diff; no main changes or production activation.
- Run a production build and full unit/serial regression. Run real PostgreSQL boundary and foundation verification against a disposable local database; fix concrete failures before claiming those checks pass.
- Finance: prove receipt/void/refund consistency, duplicate pledge gift replay, base-currency locking, allocation sums and immutable financial history. Use test-first regression cases and real database checks.
- Security and operations: prove auth rate limiting under the documented forwarded-address contract, least-privilege provisioning/restore, no cross-tenant access and correct query-plan expectations. Never relax security to make tests pass.
- Reporting and UI: prove the designation summary handles at least 1,622 groups, catalogue reads do not silently truncate, and exact cents, explicit limits, and tenant visibility hold.
- Final review: record what is actually verified, the candidate commit, open provider and operational gates, and the next module. Preserve the current Vercel/Render production activation restrictions. A draft review branch is not a production release.

Broader product completion requires more independently verified production modules: legacy evaluator capabilities are not proof of production parity. Specifically, donor imports, recurring giving, payments, grants, events, volunteer management, communications, extended receipts and customer-facing operation require their own acceptance evidence. Real integrations and RFP eligibility remain external gates. Do not conflate them with local development.
