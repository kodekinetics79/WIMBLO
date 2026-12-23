# Wimblo completion milestone — 2026-12-17

**Status: verified local review candidate; not a production release.**

Integrated the existing hardening/fundraising branch with main, preserving module and synthetic evaluator boundaries. The completion review added receipt/terminal gift consistency at the service and database layer, exact pledge replay and currency guards, fee acknowledgement suppression, tenant provisioning and restore safeguards, trustworthy edge rate limits, and large designation/report catalog support. See the fundraising pack runbook and completion plan for domain details. Project-wide development and review guidance is in `AGENTS.md`.

## Fresh verification

| Gate | Result |
|---|---|
| Application suite | 2,169 passed; 0 failed, 0 skipped |
| Serial process restart | 1 passed; 0 failed, 0 skipped |
| Production PostgreSQL 17.12 boundaries | 44 passed; 0 failed, 0 skipped |
| Production foundation verifier | Passed |
| Legacy PostgreSQL adapter | 85 passed; 0 failed, 0 skipped |
| Production build, bundle provenance, synthetic evaluation build | Passed |
| Test discipline | 0 focused, skipped, or assertion-free tests |
| Runtime dependency audit | 0 reported vulnerabilities |
| Interactive browser acceptance | Blocked: Chromium launch denied by sandbox |
| Remote CI, live restore, deployment and client acceptance | Pending |

All data was synthetic and PostgreSQL was disposable and loopback-only. Dependency audit findings are not a full security certification. The UI tests prove component/API contracts, not manual/browser accessibility conformance.

## Release conditions

1. Require remote CI and independent review of the integrated branch. Verify the real migration ledger before touching an environment: migration 22 was changed on the assumption that the prior work was unmerged and not deployed.
2. Exercise live object-store backup/restore, ingress/proxy configuration, tenant administration, monitoring and rollback against an authorized staging deployment. Validate historical actor memberships before restoring legacy audit data.
3. Walk through desktop/mobile and keyboard workflows using synthetic data; verify expected financial outcomes with a nonprofit finance reviewer.
4. Obtain customer approval for tenant configuration, retention, receipt policy and any provider activation. No legal tax deductibility is inferred, and no payment-provider settlement is implemented.

## Product roadmap — universal nonprofit scope

The production CRM and fundraising pack are a meaningful foundation, but legacy evaluator features are not proof of production SaaS parity. The versioned dependency ledger in `docs/engineering/delivery-order.json` is the authoritative development order and milestone-state record. Run `npm run check:delivery-order` before starting the next module. The following is a high-level scope summary; each milestone has its own security, data and UAT gates:

1. Donor and gift imports with preview, validation, duplicate resolution and reconciliation; year-end and extended receipt/export workflows.
2. Recurring giving, online checkout, processor reconciliation, refunds and donor portal.
3. Grants, programs and outcomes; volunteer/event registration and operational reporting.
4. Consent-aware communications and integrations with customer-controlled accounts.
5. Multi-currency/jurisdictional configuration where justified, plus full accessibility, recovery and release certification.

Do not claim the full universal nonprofit feature set, RFP compliance, or a customer-live product based on this milestone alone.
