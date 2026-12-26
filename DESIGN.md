---
name: Wimblo
description: A calm, exact, well-kept ledger for relationships, giving, and everyday work.
colors:
  accent: "#0e6170"
  accent-hover: "#084a57"
  selected-context: "#e3efed"
  selected-ink: "#174b52"
  canvas: "#f6f5f1"
  white: "#ffffff"
  table-header: "#efede6"
  ink: "#19272a"
  secondary-ink: "#3a4a4d"
  muted: "#566467"
  annotation: "#566467"
  line: "#e0ddd3"
  field-border: "#7a8588"
  control-border: "#7a8588"
  chrome: "#ffffff"
  chrome-line: "#e0ddd3"
  rail: "#15383c"
  rail-active: "#245258"
  rail-hover: "#20474b"
  chart-neutral: "#7a8987"
  highlight: "#e2ae61"
  highlight-ink: "#19272a"
  surface-hover: "#efede6"
  chart-secondary: "#5575b5"
  chart-side: "#084a57"
  chart-top: "#adcac8"
  rail-text: "#f4f9f8"
  rail-muted: "#adcac8"
  rail-line: "#7a8588"
  danger: "#b03343"
  danger-surface: "#fff1f1"
  danger-border: "#b03343"
  success: "#206c47"
  success-surface: "#f2f9f3"
  warning: "#855006"
  warning-surface: "#fff5df"
  info: "#295e9b"
  info-surface: "#ecf4ff"
  scroll-thumb: "#7a8588"
  scroll-track: "#f6f5f1"
typography:
  headline:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-.02em"
  title:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0"
  body:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0"
  label:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "12px"
    fontWeight: 500
    letterSpacing: "0"
  button:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "13px"
    fontWeight: 600
    letterSpacing: "0"
  metric:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.2
  metric-hero:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "32px"
    fontWeight: 600
    lineHeight: 1.2
  meta:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
  table-head:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.4
  group-label:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.4
rounded:
  panel: "8px"
  chip: "4px"
  control: "6px"
  keyboard: "3px"
  progress: "2px"
spacing:
  field: "4px"
  inline: "8px"
  control-x: "12px"
  section: "16px"
  panel: "22px"
  workspace-y: "24px"
  workspace-x: "32px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.white}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "6px 12px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  button-secondary:
    backgroundColor: "{colors.white}"
    textColor: "{colors.secondary-ink}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "6px 12px"
  button-danger:
    backgroundColor: "{colors.white}"
    textColor: "{colors.secondary-ink}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "6px 12px"
  input:
    backgroundColor: "{colors.white}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "10px 12px"
  nav-item:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
  nav-item-active:
    backgroundColor: "{colors.selected-context}"
    textColor: "{colors.selected-ink}"
  status:
    textColor: "{colors.muted}"
  panel:
    backgroundColor: "{colors.white}"
    rounded: "8px"
    padding: "22px"
  table-row-compact:
    backgroundColor: "{colors.white}"
    typography: "{typography.body}"
    padding: "8px 12px"
    height: "40px"
  table-row-default:
    height: "48px"
  table-row-review:
    height: "56px"
  tooltip:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.table-header}"
    rounded: "{rounded.control}"
    padding: "12px 16px"
---

# Design System: Wimblo

## Overview

Wimblo’s creative direction is **Gather**: separate pieces become one clear picture. The sculptural three-piece indigo/apricot mark remains the approved Gather asset. The production interface is a **well-kept ledger**: warm paper, ink, hairline rules and one teal pen. Chrome is light; there is no dark banner or navigation slab. Dark teal may appear in at most one small moment per screen. The older evaluator and the logo retain their historical materials; this is not a new logo or a claim of measured emotional response.

The operating workspace keeps familiar record workflows, compact typography, exact financial values, and explicit next actions. The logo is the expressive signature; ordinary tables remain quiet. About is a reading surface inside the same identity, with a larger product statement and the real mark.

The evaluator uses synthetic records and local persistence. Brand polish does not establish district endorsement, live integrations, production certification, or procurement eligibility.

## Colors

**Production ownership.** `src/production/production.css` owns the ledger root roles consumed by production workspaces; the semantic names below are stable. The legacy evaluator retains its separate prior roles in `src/wimblo.css` and `src/styles.css`. The Impeccable sidecar is a documentation adapter, not a second production theme.

| Document role | Runtime role | Consumers |
|---|---|---|
| accent / accent-hover | --river / --accent-hover | Primary action, links, active work tabs, chart selection |
| selected-context / selected-ink | --selected-context / --selected-ink | Calm, identifiable selected panels, filters and records |
| highlight | --highlight | Restrained meaningful highlight and emblem fallback; not a general status fill |
| canvas / white / table-header | --mineral / --paper / --surface-subtle | Workspace, record surfaces, table headings and contextual inspectors |
| ink / secondary-ink / muted / annotation | Corresponding CSS role | Content and supporting hierarchy |
| line / field-border / control-border | Corresponding CSS role | One-pixel surfaces, fields, controls |
| chrome / chrome-line | --chrome / --chrome-line | Top bar and left menu surface, and the hairline that separates them from the page |
| rail / rail-active / rail-hover / rail-text / rail-muted / rail-line | Corresponding CSS role | Dark teal and its supporting text, kept for a rare small accent; never the navigation or top bar |
| (derived) | --rule | Ink at 12%, for the ledger rule under titles |
| accent / chart-secondary | --river / --data-organization | Distinguishable teal and blue series with persistent labels and values |
| danger / danger-surface / danger-border | --alert / --danger-surface / --alert | Destructive actions and recovery |
| success / warning / info, paired surfaces | Corresponding CSS role | Explicit semantic status, not decorative KPI colors |
| scroll-thumb / scroll-track | Corresponding CSS role | Global scroll baseline; navigation scroll remains bounded |

Teal signals action, focus and the active place in navigation, and nothing else. Warm paper and white surfaces preserve contrast and visual hierarchy. Honey-gold is reserved for a specifically meaningful highlight, never generic KPI decoration. Selected states use a subtle teal tint, clear border, and text. Status uses explicit text/icons with distinct success, warning, error and information pairs; color alone never communicates business meaning. Chart values remain labeled and inspectable. This restrained role system is a usability hypothesis supported by contrast and browser checks, not a claim of universal color psychology or user preference.

## Typography

Self-hosted IBM Plex Sans, weights 400/500/600, owns both operating and display text. Body is 13px with normal tracking and 1.5 line height; tight tracking is reserved for titles and figures. Page titles are 24px/600, mobile 22px. Section titles are 16px/600; About section titles use 20px. Figures follow one rule per view: a single hero figure at 32px (mobile 28px) and every other figure at 22px (mobile 20px) in secondary ink. Metadata, table headings and navigation group labels are 12px sentence case. Nothing in the product is set below 12px and nothing is uppercase. About’s introduction is 42px, 34px at intermediate width, 32px on mobile. Login statement is 42px/500, mobile 32px. Avoid making ordinary workflows look like marketing pages.

Numbers use tabular figures. Monetary values stay right aligned, unwrapped, and never truncated. Supporting paragraphs keep a bounded measure, while the About introduction uses a 52ch maximum. Labels remain visible and left aligned.

## Visual hierarchy

Hierarchy is carried by size, weight and colour together, so no view asks for everything at once.

- **Size:** page title 24 > section title 16 > body 13 > metadata 12. One hero figure per view; the rest recede.
- **Colour:** ink for what to read first, secondary ink for supporting values, muted for metadata, accent only for things you can act on. A calm teal selected treatment and teal navigation marker make the active context visible without competing with primary actions.
- **Weight:** 600 for titles, figures and actions; 400/500 for everything else. A status or badge is plain text, never a chip; an icon appears only for inactive states (voided, declined, closed, do not contact).
- **Guidance:** each screen's one-line guidance is a quiet eyebrow above the title, never a second heading.
- **Charts:** flat bars, one accent for the selected month, grey for the rest. Bars are keyboard-focusable; the inspector below states the exact saved value.

## Layout

The production shell uses a 232px sticky navigation rail (72px collapsed), a 60px sticky top bar and a fluid workspace up to 1500px. The legacy evaluator retains its 220px rail and 64px topbar. Main navigation scrolls separately while brand and profile remain available. Adding About must not clip workflow destinations.

At 700px and below, use the existing mobile drawer, 56px topbar, and 20px/16px workspace padding. Prioritized mobile records replace desktop tables rather than shrinking every column. Table headers and the first column remain sticky on desktop inside the bounded record scroller. Compact/default/review density remains 40/48/56px.

About uses a two-column introduction and three definition rows on desktop. On mobile, the introduction, relationship definitions, and provider/evaluator sections stack naturally, with no centered operating labels or fixed-height content traps. Long forms retain document scroll ownership.

## Elevation & Depth

Working panels are flat, with one-pixel borders and no shadows. Three warm surface values establish hierarchy. Hover changes the surface, not elevation. The sticky topbar is opaque.

The navigation rail and top bar are white with one hairline each; the selected row is teal-tinted with a narrow teal marker. Only the search results carry a shadow, one neutral ink; dialogs are flat with a border over a dimmed page. The operating brief opens with the page title and date, then a strip of figures from loaded records, the directory beside a short Start with list, and the workspaces the role can open as rows. The transparent Gather mark keeps its restrained relief as the only dimensional element in the product chrome. Working panels, navigation, the top bar and buttons are flat. Hover changes surface colour only and never moves labels or changes hit boxes.

The 3D Gather raster supplies physical depth in branding. The giving chart retains its explicit flat/depth toggle and labeled exact-value inspector. No animated or decorative glow is added to records.

## Shapes

Controls use 6px corners; record panels and overview/context strips use 8px. About’s introduction uses 12px. The mark has no background tile, border or enclosing rounded square. Navigation uses a 44px transparent sculpture with restrained directional relief; login uses the same transparent material at a larger size. Preserve a four-pixel spacing rhythm and consistently sized Lucide icons. Do not scatter rounded pastel icon tiles across ordinary records.

## Production primitives

`production.css` defines these once; module stylesheets adjust layout only.

- **Page header** `.prod-page-head`: the h1, an optional line of text and the page actions, sitting on a 1px ink-12% rule with a 24px by 2px teal tick at its start. This ledger rule is the signature of the product; use it once per view. `.prod-section-head` is the h2 version, with a plain hairline.
- **Figures** `.prod-stats`: three or four tabular figures separated by hairlines, each with its label in small muted text beneath. Never boxed tiles.
- **Buttons** `.prod-primary`, `.prod-secondary` (white, field border, ink text), `.prod-quiet` (teal text, no border), `.prod-danger`. One primary per region.
- **Rows and tables** `.prod-rows`, `.prod-table`: hairline rows, a stronger line under the head, figures right aligned with `.prod-num`.
- **States** `.prod-loading` is a static skeleton shaped like the page, with its message for assistive technology. `.prod-empty` says what is missing and offers the next action. `.prod-state.prod-error` stays on white with a red border and a retry.
- **Motion**: the view inside `.prod-route` fades in and rises 4px over 200ms when the route changes. The left menu keeps its own motion. Everything else changes colour only, and all of it is off under reduced motion.

## Components

`Brand.jsx` owns mark and wordmark composition. `public/brand/wimblo-gather-{48,128,320,640}.webp` are responsive runtime rasters with a 32 px PNG favicon; the full-resolution source remains a local provenance master and is not tracked. Asset provenance is in BRAND-ASSETS.md. Explicit image dimensions reserve geometry.

Buttons follow one ladder: primary (filled teal, one per region), secondary (outlined), danger (outlined red), and text (accent text with a hover surface). Heights are 36px by default, 28px for row-level and small actions, 44px at 700px and below. Row actions inside tables use a quieter outline so they do not compete with the page's primary action. Disabled controls use a neutral surface, never reduced opacity. A keyboard-shortcut chip is not shown inside buttons. `src/design-system.css` loads last and owns this layer.

`ScreenGuide` and `HelpHint` preserve hover/focus/click guidance. `Fields`, `RecordForm`, and `GiftForm` remain the canonical form owners. Native select/date/time popups remain browser-owned; this theme styles their closed controls. `Workspace` owns navigation, editor state, role-sensitive actions, and live-status feedback; About uses that same navigation handler.

Hover color feedback takes 80ms; navigation edge lighting and the selected row’s one-time lighting transition take 120ms. The mobile drawer retains 120ms motion. No bounce or ambient motion is added. Reduced motion disables transitions and animation. Focus, caret, text selection, and all owned scrollbars use palette roles, with forced-colors support.

## Do's and Don'ts

- Use the logo for memorable expression; keep dense work screens calm and predictable.
- Preserve posted monetary contributions, commitments, in-kind support, and receipt reconciliation as separate concepts.
- Make the next action explicit and show supporting records behind totals.
- Keep synthetic/evaluator scope and provider identity honest.
- Do not use gradients, glass blur, glow or decorative shadows anywhere, rainbow metric tiles, color-only statuses, pseudo-3D charts, or icons that only decorate a table cell.
- Do not turn this brand change into a rewrite of financial, permission, reservation, or contact-preference behavior.


## SVG clarity refinement — September 13, 2026

User authorized intelligent use of [SVGL](https://svgl.app/) as inspiration. Preserve Gather's approved generated sculptural mark and indigo/apricot materials. No third-party product logos are incorporated. The existing Lucide family now uses a shared 16px/1.75-stroke control treatment; navigation disclosure arrows are drawn Lucide chevrons rather than text glyphs. Icons retain their original semantic labels and business actions.

Icon-only controls have consistent 36px geometry, six-pixel corners and hairline hover/open-state boundaries with 80ms color feedback. Mobile topbar actions use 44px targets; the menu symbol retains 20px visibility. Help triggers retain hover/focus/click guidance and visible open-state treatment through the existing DOM state. Header action spacing uses the four-pixel grid. Reduced-motion and forced-colors overrides remain authoritative. This refinement adds no integration, qualification or finance-completion claims.

## Legacy workspace surface pass (2026-12)

The legacy workspace (`App.jsx`, `npm run dev:legacy`) is not the teal production shell above. Its roles live in `src/wimblo.css`; `src/design-system.css` (loaded last) finalises them.

- **Surfaces** are neutral graphite: canvas `#f7f7f5`, cards `#ffffff`, hairline `#e3e2de`. The warm cream and the peach selected-context tint are gone; `--selected-context` is a cool `#ebeef3`.
- **Rail** is a light neutral (`--rail`), not a navy slab. The active item is a white step with a hairline and an accent icon. The Gather raster is replaced here by a flat inline-SVG mark (`Brand.jsx`); the raster stays only as favicon and in the production shell.
- **Figures** open with a 1px ink rule over a hairline. The first figure is the hero (36px, unboxed); the others are secondary (22px). No tinted cell.
- **Chart**: the selected month takes the accent, every other bar is neutral; the chart sits flat inside its panel with no second border.
- **Sign-in** is a plain two-column page on neutral surfaces, with no rendered object and no boxed proof panel.
- **Motion**: one 200ms ease-out fade-and-rise for page content, opacity and transform only, with a 30ms stagger; hover and focus use named colour transitions; reduced-motion removes all of it.
