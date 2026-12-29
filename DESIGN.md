---
name: Wimblo
description: A clear, warm workspace in indigo and apricot for relationships, giving, and everyday work.
colors:
  accent: "#4b3fc7"
  accent-hover: "#3a30a3"
  selected-context: "#eeecfd"
  selected-ink: "#2f2795"
  canvas: "#f5f4fb"
  white: "#ffffff"
  table-header: "#f1eff9"
  ink: "#1d1b39"
  secondary-ink: "#3b3960"
  muted: "#5d5b7c"
  annotation: "#5d5b7c"
  line: "#e7e5f3"
  field-border: "#7f7ca1"
  control-border: "#7f7ca1"
  chrome: "#ffffff"
  chrome-line: "#e7e5f3"
  rail: "#1c1842"
  rail-active: "#37307a"
  rail-hover: "#2b2660"
  chart-neutral: "#8f8cb0"
  highlight: "#f2a35e"
  highlight-ink: "#1d1b39"
  surface-hover: "#f1eff9"
  chart-secondary: "#a85d17"
  chart-side: "#3a30a3"
  chart-top: "#aca8d6"
  rail-text: "#e4e2fa"
  rail-muted: "#aca8d6"
  rail-line: "#4a4670"
  danger: "#b03343"
  danger-surface: "#fff1f1"
  danger-border: "#b03343"
  success: "#14663c"
  success-surface: "#e2f4ea"
  warning: "#8f4e00"
  warning-surface: "#fff0d9"
  info: "#20579b"
  info-surface: "#e6f0fc"
  scroll-thumb: "#7f7ca1"
  scroll-track: "#f5f4fb"
typography:
  headline:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "28px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-.02em"
  title:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0"
  body:
    fontFamily: "'IBM Plex Sans', sans-serif"
    fontSize: "14px"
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
    fontSize: "14px"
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
  panel: "14px"
  chip: "999px"
  control: "10px"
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
    textColor: "{colors.rail-text}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
  nav-item-active:
    backgroundColor: "{colors.rail-active}"
    textColor: "{colors.white}"
  status:
    textColor: "{colors.muted}"
  panel:
    backgroundColor: "{colors.white}"
    rounded: "14px"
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

Wimblo’s creative direction is **Gather**: separate pieces become one clear picture. The sculptural three-piece indigo/apricot mark is the approved Gather asset, and since December 29, 2026 the production interface takes its colours from it: **indigo** for the left menu and for action, **apricot** as the one warm highlight, on a pale lavender-grey page with white panels. The owner rejected the earlier flat teal “ledger” look as not polished and approved this one.

The workspace should look like a finished product and stay calm to work in: a dark left menu that anchors the page, raised white panels, generous 14px text, exact financial values, and one clear next action per view. The logo stays the expressive signature.

The evaluator uses synthetic records and local persistence. Brand polish does not establish district endorsement, live integrations, production certification, or procurement eligibility.

## Colors

**Production ownership.** `src/production/production.css` owns the root roles consumed by production workspaces; the semantic names below are stable. The legacy evaluator retains its separate prior roles in `src/wimblo.css` and `src/styles.css`. The Impeccable sidecar is a documentation adapter, not a second production theme.

| Document role | Runtime role | Consumers |
|---|---|---|
| accent / accent-hover | --river / --accent-hover | Primary action, links, active work tabs, chart selection |
| selected-context / selected-ink | --selected-context / --selected-ink | Calm, identifiable selected panels, filters and records |
| highlight | --highlight | The apricot accent: active menu marker, the signed-in initials, the headline series in a chart; never body text on white |
| canvas / white / table-header | --mineral / --paper / --surface-subtle | Workspace, record surfaces, table headings and contextual inspectors |
| ink / secondary-ink / muted / annotation | Corresponding CSS role | Content and supporting hierarchy |
| line / field-border / control-border | Corresponding CSS role | One-pixel surfaces, fields, controls |
| chrome / chrome-line | --chrome / --chrome-line | Top bar surface and the hairline that separates it from the page |
| rail / rail-active / rail-hover / rail-text / rail-muted / rail-line | Corresponding CSS role | The deep indigo left menu and the sign-in statement panel |
| (derived) | --rule / --lift | Ink at 10% for section rules; the soft two-layer shadow of a panel |
| accent / chart-secondary | --river / --data-organization | Distinguishable indigo and burnt-apricot series with persistent labels and values |
| danger / danger-surface / danger-border | --alert / --danger-surface / --alert | Destructive actions and recovery |
| success / warning / info, paired surfaces | Corresponding CSS role | Explicit semantic status, not decorative KPI colors |
| scroll-thumb / scroll-track | Corresponding CSS role | Global scroll baseline; navigation scroll remains bounded |

Indigo signals action, focus and selection. Apricot is the single warm accent and is never generic decoration on every card. Selected states use a pale indigo tint and text. Status uses explicit words, with distinct success, warning, error and information pairs; colour alone never communicates business meaning. Chart values remain labelled and inspectable.

## Typography

Self-hosted IBM Plex Sans, weights 400/500/600, owns both operating and display text. Body is 14px with normal tracking and 1.5 line height; tight tracking is reserved for titles and figures. Page titles are 28px/600, mobile 22px. Section titles are 16px/600; About section titles use 20px. Figures follow one rule per view: a single hero figure at 44px (mobile 32px) and every other figure at 22px. Metadata, table headings and navigation group labels are 12px sentence case. Nothing in the product is set below 12px and nothing is uppercase. About’s introduction is 42px, 34px at intermediate width, 32px on mobile. Login statement is 42px/500, mobile 32px. Avoid making ordinary workflows look like marketing pages.

Numbers use tabular figures. Monetary values stay right aligned, unwrapped, and never truncated. Supporting paragraphs keep a bounded measure, while the About introduction uses a 52ch maximum. Labels remain visible and left aligned.

## Visual hierarchy

Hierarchy is carried by size, weight and colour together, so no view asks for everything at once.

- **Size:** page title 28 > section title 16 > body 14 > metadata 12. One hero figure per view; the rest recede.
- **Colour:** ink for what to read first, secondary ink for supporting values, muted for metadata, accent only for things you can act on. A pale indigo selected treatment and the apricot menu marker make the active context visible without competing with primary actions.
- **Weight:** 600 for titles, figures and actions; 400/500 for everything else. A record’s status may be a small rounded pill that carries its words; tags and lists are chips. An icon appears where it names the state.
- **Guidance:** each screen's one-line guidance is a quiet eyebrow above the title, never a second heading.
- **Charts:** flat bars, one accent for the selected month, grey for the rest. Bars are keyboard-focusable; the inspector below states the exact saved value.

## Layout

The production shell uses a 232px sticky navigation rail (72px collapsed), a 68px sticky top bar and a fluid workspace up to 1500px. The legacy evaluator retains its 220px rail and 64px topbar. Main navigation scrolls separately while brand and profile remain available. Adding About must not clip workflow destinations.

At 700px and below, use the existing mobile drawer, 56px topbar, and 20px/16px workspace padding. Prioritized mobile records replace desktop tables rather than shrinking every column. Table headers and the first column remain sticky on desktop inside the bounded record scroller. Compact/default/review density remains 40/48/56px.

About uses a two-column introduction and three definition rows on desktop. On mobile, the introduction, relationship definitions, and provider/evaluator sections stack naturally, with no centered operating labels or fixed-height content traps. Long forms retain document scroll ownership.

## Elevation & Depth

Panels sit on the page with a hairline and one soft, short shadow (`--lift`); that is the only elevation on a page. Dialogs and search results use the deeper `--dialog-shadow`. Primary buttons carry a small indigo shadow. Hover changes colour only, never position or size. The sticky top bar is opaque white.

The left menu is solid deep indigo; the active row is a lighter indigo with a narrow apricot marker that slides between items. The Gather mark sits on a white rounded tile so it reads on the dark ground.

The 3D Gather raster supplies physical depth in branding. The giving chart retains its explicit flat/depth toggle and labelled exact-value inspector. No animated or decorative glow is added to records.

## Shapes

Controls use 10px corners, panels 14px, the summary banner 16px; chips and status pills are fully round. Preserve a four-pixel spacing rhythm and consistently sized Lucide icons.

## Production primitives

`production.css` defines these once; module stylesheets adjust layout only.

- **Page header** `.prod-page-head`: the h1, an optional line of text and the page actions, with no rule beneath. `.prod-section-head` is the h2 version inside a panel, with a hairline.
- **Figures** `.prod-stats`: three or four tabular figures separated by hairlines, each with its label in small muted text beneath. Never boxed tiles.
- **Buttons** `.prod-primary`, `.prod-secondary` (white, soft border), `.prod-quiet` (indigo text, no border), `.prod-danger`. One primary per region.
- **Rows and tables** `.prod-rows`, `.prod-table`: hairline rows, a stronger line under the head, figures right aligned with `.prod-num`.
- **States** `.prod-loading` is a static skeleton shaped like the page, with its message for assistive technology. `.prod-empty` says what is missing and offers the next action. `.prod-state.prod-error` stays on white with a red border and a retry.
- **Motion**: the view inside `.prod-route` fades in and rises 4px over 200ms when the route changes. The left menu keeps its own motion. Everything else changes colour only, and all of it is off under reduced motion.

## Components

`Brand.jsx` owns mark and wordmark composition. `public/brand/wimblo-gather-{48,128,320,640}.webp` are responsive runtime rasters with a 32 px PNG favicon; the full-resolution source remains a local provenance master and is not tracked. Asset provenance is in BRAND-ASSETS.md. Explicit image dimensions reserve geometry.

Buttons follow one ladder: primary (filled indigo, one per region), secondary (outlined), danger (outlined red), and text (accent text with a hover surface). Heights are 40px by default, 32px for row-level and small actions, 44px at 700px and below. Row actions inside tables use a quieter outline so they do not compete with the page's primary action. Disabled controls use a neutral surface, never reduced opacity. A keyboard-shortcut chip is not shown inside buttons. `src/design-system.css` loads last and owns this layer.

`ScreenGuide` and `HelpHint` preserve hover/focus/click guidance. `Fields`, `RecordForm`, and `GiftForm` remain the canonical form owners. Native select/date/time popups remain browser-owned; this theme styles their closed controls. `Workspace` owns navigation, editor state, role-sensitive actions, and live-status feedback; About uses that same navigation handler.

Hover color feedback takes 80ms; navigation edge lighting and the selected row’s one-time lighting transition take 120ms. The mobile drawer retains 120ms motion. No bounce or ambient motion is added. Reduced motion disables transitions and animation. Focus, caret, text selection, and all owned scrollbars use palette roles, with forced-colors support.

## Do's and Don'ts

- Use the logo for memorable expression; keep dense work screens calm and predictable.
- Preserve posted monetary contributions, commitments, in-kind support, and receipt reconciliation as separate concepts.
- Make the next action explicit and show supporting records behind totals.
- Keep synthetic/evaluator scope and provider identity honest.
- Do not use gradients, glass blur or glow anywhere, shadows other than the two named ones, rainbow metric tiles, color-only statuses, pseudo-3D charts, or icons that only decorate a table cell.
- Do not turn this brand change into a rewrite of financial, permission, reservation, or contact-preference behavior.


## SVG clarity refinement — September 13, 2026

User authorized intelligent use of [SVGL](https://svgl.app/) as inspiration. Preserve Gather's approved generated sculptural mark and indigo/apricot materials. No third-party product logos are incorporated. The existing Lucide family now uses a shared 16px/1.75-stroke control treatment; navigation disclosure arrows are drawn Lucide chevrons rather than text glyphs. Icons retain their original semantic labels and business actions.

Icon-only controls have consistent 36px geometry, six-pixel corners and hairline hover/open-state boundaries with 80ms color feedback. Mobile topbar actions use 44px targets; the menu symbol retains 20px visibility. Help triggers retain hover/focus/click guidance and visible open-state treatment through the existing DOM state. Header action spacing uses the four-pixel grid. Reduced-motion and forced-colors overrides remain authoritative. This refinement adds no integration, qualification or finance-completion claims.

## Legacy workspace surface pass (2026-12)

The legacy workspace (`App.jsx`, `npm run dev:legacy`) is not the indigo production shell above. Its roles live in `src/wimblo.css`; `src/design-system.css` (loaded last) finalises them.

- **Surfaces** are neutral graphite: canvas `#f7f7f5`, cards `#ffffff`, hairline `#e3e2de`. The warm cream and the peach selected-context tint are gone; `--selected-context` is a cool `#ebeef3`.
- **Rail** is a light neutral (`--rail`), not a navy slab. The active item is a white step with a hairline and an accent icon. The Gather raster is replaced here by a flat inline-SVG mark (`Brand.jsx`); the raster stays only as favicon and in the production shell.
- **Figures** open with a 1px ink rule over a hairline. The first figure is the hero (36px, unboxed); the others are secondary (22px). No tinted cell.
- **Chart**: the selected month takes the accent, every other bar is neutral; the chart sits flat inside its panel with no second border.
- **Sign-in** is a plain two-column page on neutral surfaces, with no rendered object and no boxed proof panel.
- **Motion**: one 200ms ease-out fade-and-rise for page content, opacity and transform only, with a 30ms stagger; hover and focus use named colour transitions; reduced-motion removes all of it.
