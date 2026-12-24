# Crisp navigation and humanized copy — 2026-12-23

Baseline: Harbor & Canopy, 49a758533bab90008e30e8ee6c04c4011f87b1dc. Scope: local shared production workspace navigation and copy, not a full module redesign.

- Group existing permission-filtered routes under Workspace, Giving & growth, Community, Operations and Management, with a fallback for unknown routes. No access expansion or route changes.
- Improve action guidance, loaded-record count labels and visual hierarchy. Preserve actual metric semantics; avoid misleading directory totals.
- Three expected failing tests before implementation. Focused application/UI/brand/settings checks: 42 passed, zero skipped or failed. Build passed; final diff whitespace clean.
- Isolated PostgreSQL 17, schema 73: real desktop and mobile browser journeys verified grouping, permission boundaries, selection, guidance, filters, creation, import entry, reduced motion and keyboard behavior. Management links were genuinely scrolled into view, settings opened, current-page state checked and home restored. Both viewports passed; isolated fixture cleanup verified.
- Desktop and regular mobile captures independently visually inspected; settled management/drawer captures retained along with browser assertions. Local review logs and screenshots are under outputs/wimblo-consolidation-retention-20261223.ETjH91/checks (crisp-nav-*).
- No schema/API/dependency changes. No new business workflow credited: local ledger remains 91/95 (95.8%). W02 is next in dependency order. Production and hosted exact-SHA certification remain unestablished. Quotes remain internal pending customer acceptance rule.
