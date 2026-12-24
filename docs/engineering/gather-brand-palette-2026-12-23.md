# Wimblo Gather palette — enterprise nonprofit workspace

Baseline `85c6c7bc828c59661ebf274ad5f0706997fde687`. User requested an intelligent color palette for nonprofit, donor, fundraising and community-service operators. Preserve the approved Gather identity and mark in BRAND.md and DESIGN.md, not a new arbitrary brand. The goal is a warm, trustworthy operational interface with clear prioritization and restrained accent use.

| Role | Color |
|---|---|
| Deep indigo navigation/readable text | `#1C2942` |
| Primary action and focus | `#314568` |
| Warm apricot brand highlight (sparingly) | `#FFB07C` |
| Impact teal, secondary data series | `#276A60` |
| Warm mineral canvas | `#F5F3F0` |
| Soft white paper surface | `#FFFDFA` |
| Supporting text | `#586172` |
| Danger with explicit label/icon | `#922E35` |

Production CSS now shares approved root tokens rather than overriding them in the shell; apricot remains a small navigation marker, not expansive decorative peach panels. Existing modern spacing, responsive shell, guided actions and directory charts preserved. Secondary teal is visually distinct and paired with textual labels, not a replacement for brand indigo. No API, schema, dependencies or data behavior changed.

Two genuine palette tests failed against prior root/shell before implementation. Fresh 33/33 targeted tests including 14 contrast pairs, production build and diff checks passed. Actual cached disposable PostgreSQL 17 schema 73 workspace-guide desktop 1440px and mobile 320px journeys passed: permission scope, guides, filters, create/import entry, keyboard/reduced motion, scoped accessibility/reflow and cleanup. Both screenshots independently inspected, no clipping in reviewed operating brief. Private synthetic logs/screenshots retained outside source. This is shared color/shell acceptance, not a comprehensive module-by-module visual or accessibility certification, and not production release. W02 remains next product milestone; 91/95 workflow metric unchanged.
