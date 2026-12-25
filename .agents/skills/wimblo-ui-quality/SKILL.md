---
name: wimblo-ui-quality
description: Polish Wimblo production UX using the existing design system and truthful persisted data. Use for focused interface, interaction or copy improvements, routing the requested design and review plugins without treating visual polish as product acceptance.
---

# UI quality and data truth

No skill guarantees feature completeness or production readiness. Use observed, revision-bound implementation and acceptance evidence. Read the affected production screen, API contract, existing components and current diff before replacing UI or expanding the brief.

## Select the relevant workflow

Resolve installed entrypoints through [skill routing](../../../docs/engineering/skill-routing.md); read only the selected workflow and its required references. These routes do not require every plugin on every task:

- **Taste:** `engineering-suite-taste:entry-taste` for frontend hierarchy, typography, spacing, responsive behavior and implementation quality.
- **Ponytail:** `engineering-suite-ponytail:entry-ponytail` for the requested implementation/review mode; use a focused review for maintainability rather than automatically commissioning a whole-repository audit.
- **Superdesign:** `superdesign:superdesign` for requested visual exploration or canvas iteration. Reuse valid saved target context under its workflow. Installed instructions do not establish CLI authentication; verify availability when used. A draft is a design reference, not a working production feature.
- **Codex Security:** `codex-security:security-diff-scan` when security review is requested or changed authorization, untrusted content, sensitive data or executable behavior warrants it. Follow its runtime and evidence contract; no mandatory full scan for cosmetic edits. Daybreak remote scans remain a separate route.
- **Unslop:** `unslop` is installed user-level as a bounded adaptation for focused UI/copy polish, not the full upstream bundle. Follow its local limits: truthful product data, no automatic installs/uploads/paid generation; optional capture only on explicit request for a trusted, non-private target with trusted existing dependencies and fresh outputs outside Git. Its capture helper is not a sanitizer.
- **Graphify:** `graphify` is installed user-level as a read-only adapter for explicitly requested queries over an existing selected graph. Follow the curated source and traversal restrictions in [efficient delivery](../wimblo-efficient-delivery/SKILL.md). No CLI invocation, graph builds/refreshes or provider calls; installation is not graph execution, UI acceptance or security certification.

## Improve the actual journey

Choose concrete defects in task completion, information hierarchy, forms, error recovery, keyboard/focus, contrast or mobile layout. Reuse working forms, components, tokens and actual product screens. Keep navigation, permissions and unavailable capabilities truthful; do not turn a polish request into a product rebuild.

Render records, balances, statuses and summaries from authorized persisted API state. A successful empty query is distinct from denied, unavailable, loading or failed requests. Preserve stale-conflict recovery and provider-disabled states; never hide missing functionality behind invented metrics, customer examples, fake saves or fake sends. Generated inputs belong only in isolated tests, not production fallbacks.

Verify affected interactions in the rendered production UI at appropriate desktop/mobile widths, including keyboard/focus and relevant failure states. Report before/after defects and checks actually run. Use [real-data acceptance](../wimblo-real-data-acceptance/SKILL.md) for persistence or capability claims and [schema/financial review](../wimblo-schema-financial-review/SKILL.md) when changing financial behavior. A screenshot, canvas draft or accessibility scan alone does not establish production readiness; keep local checks, CI, deployment and customer acceptance distinct.
