---
name: Crane
description: A modern macOS glass workbench for dependable remote file operations.
colors:
  accent-dark: "#0A84FF"
  accent-light: "#007AFF"
  selection-dark: "#0058D0"
  selection-light: "#0064E1"
  window-dark: "#0B0C0E"
  surface-dark: "#121316"
  raised-dark: "#1C1D21"
  glass-dark: "rgba(30, 31, 36, 0.20)"
  fill-dark: "rgba(255, 255, 255, 0.06)"
  text-dark: "#F5F5F7"
  secondary-text-dark: "#A1A1A6"
  tertiary-text-dark: "#6E6E73"
  border-dark: "rgba(255, 255, 255, 0.08)"
  border-strong-dark: "rgba(255, 255, 255, 0.14)"
  window-light: "#ECECEF"
  surface-light: "#FFFFFF"
  raised-light: "#FFFFFF"
  glass-light: "rgba(246, 246, 248, 0.26)"
  fill-light: "rgba(0, 0, 0, 0.045)"
  text-light: "#1D1D1F"
  secondary-text-light: "#6E6E73"
  tertiary-text-light: "#A1A1A6"
  border-light: "rgba(0, 0, 0, 0.08)"
  border-strong-light: "rgba(0, 0, 0, 0.14)"
  destructive: "#FF453A"
  success: "#30D158"
  caution: "#FFD60A"
typography:
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.333
    letterSpacing: "-0.01em"
  toolbar-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.385
    letterSpacing: "normal"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.35
    letterSpacing: "normal"
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: "0.01em"
  mono:
    fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.35
    letterSpacing: "normal"
rounded:
  xs: "5px"
  sm: "8px"
  md: "10px"
  lg: "14px"
  xl: "18px"
  capsule: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  xxl: "24px"
components:
  button-primary-dark:
    backgroundColor: "{colors.selection-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "6px 12px"
    height: "28px"
  button-primary-light:
    backgroundColor: "{colors.selection-light}"
    textColor: "{colors.surface-light}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "6px 12px"
    height: "28px"
  field-dark:
    backgroundColor: "{colors.fill-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "5px 9px"
    height: "28px"
  field-light:
    backgroundColor: "{colors.fill-light}"
    textColor: "{colors.text-light}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "5px 9px"
    height: "28px"
  glass-panel-dark:
    backgroundColor: "{colors.glass-dark}"
    textColor: "{colors.text-dark}"
    rounded: "{rounded.lg}"
    padding: "12px"
  glass-panel-light:
    backgroundColor: "{colors.glass-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.lg}"
    padding: "12px"
---

# Design System: Crane

## Overview

**Creative North Star: "The Glass Workbench"**

Crane should feel like a first-class modern macOS utility: the spatial confidence of a professional workbench, the material refinement of Apple liquid glass, the calm finish of Raycast, and the disciplined panel logic of VS Code. The system is native-feeling rather than decorative. It uses translucent material to clarify the window's layers, not to make every object look frosted.

This is the target specification for the app-wide redesign, not a description of every shipped detail. Current tokens live in `src/renderer/src/assets/main.css`; implemented workflows are documented in [FEATURES.md](FEATURES.md). Preserve Crane's dual-pane model, compact information density, workflows, keyboard behavior, terminology, and safety cues while evolving the visual shell.

Apple, Raycast, and VS Code are craft references, not templates. Crane must remain recognizable through its symmetric local/remote workspace, connection identity, transfer-state language, and blue focus signal. Text or product features shown inside reference screenshots are never part of this specification.

**Key Characteristics:**

- Restrained neutral palette with one system-blue interaction accent.
- Liquid glass on structural chrome; optically stable surfaces behind operational data.
- Dense, aligned, resizable workspace regions with hairline separation.
- Native macOS control proportions, typography, focus, and motion.
- Clear pane identity and transfer state without ornamental dashboard chrome.

## Colors

The palette follows the user's macOS appearance. Dark and light are equally authored; neither is a tinted inversion of the other.

### Primary

- **Focus Blue Dark** (`#0A84FF`): active pane, primary action, focused control, live transfer, and selected navigation state in dark appearance.
- **Focus Blue Light** (`#007AFF`): the corresponding interaction signal in light appearance.

### Neutral

- **Night Window** (`#0B0C0E`): dark window backdrop visible behind glass chrome.
- **Night Workspace** (`#121316`): stable dark file panes and data surfaces.
- **Night Glass** (`rgba(30, 31, 36, 0.20)`): the dark sidebar tint. It layers over the 0.66 `--chrome-tint` so the native material shows through, reaching about 0.72 combined coverage.
- **Dark Primary Text** (`#F5F5F7`) and **Dark Secondary Text** (`#A1A1A6`): high-confidence text and quieter metadata.
- **Morning Window** (`#ECECEF`): light window backdrop visible behind glass chrome.
- **Morning Workspace** (`#FFFFFF`): stable light file panes and data surfaces.
- **Morning Glass** (`rgba(246, 246, 248, 0.26)`): the light sidebar tint. It layers over the 0.62 `--chrome-tint`, reaching about 0.72 combined coverage.
- **Light Primary Text** (`#1D1D1F`) and **Light Secondary Text** (`#6E6E73`): Apple's familiar neutral contrast range.
- **Dark Hairline** (`rgba(255, 255, 255, 0.08)`) and **Light Hairline** (`rgba(0, 0, 0, 0.08)`): panel edges, table dividers, and material boundaries.
- **Selection Blue Dark** (`#0058D0`) and **Selection Blue Light** (`#0064E1`): selected rows and primary buttons, sized for white text at WCAG AA (≥4.5:1) or better.

### Semantic

- **Destructive Coral** (`#FF453A`): destructive actions and failures only.
- **Verified Green** (`#30D158`): completed transfers, verified results, and healthy connection status.
- **Caution Yellow** (`#FFD60A`): trust decisions, host-key changes, and consequential warnings.

### Named Rules

**The Glass Has a Job Rule.** Use translucency for structural chrome—sidebar, titlebar, inspector, transfer panel chrome, popovers, and dialogs. File rows, long-form text, forms, and dense tables sit on stable surfaces. Glass never lowers text contrast or makes one pane's content bleed into another.

**The One Blue Signal Rule.** Blue means current focus, selection, navigation, or progress. It is not ambient decoration. On a typical working screen, blue should occupy less than ten percent of the area.

**The Semantic Color Rule.** Red, green, and yellow describe consequential states. Favorite labels may retain their user-selected colors, but no other component borrows those hues decoratively.

## Typography

**Display Font:** None. Crane is an operating surface, not a marketing page.

**Body Font:** macOS system UI stack (`-apple-system`, `BlinkMacSystemFont`, `SF Pro Text`, with Inter as the packaged fallback).

**Label/Mono Font:** `SF Mono`, Menlo, or `ui-monospace` for paths, permissions, fingerprints, sizes where alignment matters, and machine-oriented values.

**Character:** Native, compact, and quiet. Hierarchy comes from weight, contrast, and placement rather than oversized headings or aggressive tracking.

### Hierarchy

- **Toolbar location** (600, `13px`, `1.385`): current location and inspector title.
- **Dialog or Settings title** (600, `15px`, `1.333`): the one larger moment in routine chrome.
- **Body / file row** (400, `13px`, `1.35`): names, form values, and primary operational copy.
- **Emphasized body** (500–600, `13px`): selected navigation labels, primary row labels, and status summaries.
- **Label / metadata** (500, `11px`, `1.2`): column headers, section labels, supporting values, and compact status lines. Use title case or sentence case; avoid all caps except established technical abbreviations.
- **Machine value** (400, `12px`, `1.35`, tabular numerals where applicable): paths, fingerprints, permissions, byte counts, rates, ports, and timestamps.

### Named Rules

**The Native Scale Rule.** The working interface stays between `11px` and `14px`. Larger text is reserved for empty states and first-run connection moments, never routine chrome.

## Layout

Crane keeps its dual-pane workspace: the left pane starts local, and the right pane is the server. The left pane can be replaced with a second server for remote-to-remote work and restored to the local disk. The outer frame is edge-to-edge and window-native, inspired by VS Code's disciplined tool geometry rather than card-based web dashboards. Regions join through hairlines and material changes; they do not float as unrelated rounded cards.

- **Unified titlebar/toolbar:** `46–52px` high, draggable where empty, with traffic-light clearance, history controls leading, active-location title centered or optically centered, and task controls trailing.
- **Primary sidebar:** `232–264px` wide, full height beneath the titlebar material, translucent, optionally resizable, and never narrower than an icon plus a readable favorite name. Devices, Folders, and Favorites preserve their order. A footer holds `32px` round icon buttons: Settings on the left and Update on the right, with room for future utilities on the left; the update button's border is its download progress ring. While the countdown runs it shows only the faint track, and the update focus ring sits outside the progress ring.
- **Workspace:** two equal panes by default with a draggable divider. Each pane keeps breadcrumb, column header, virtualized list, and status line. The active pane is identified by a restrained blue focus treatment on its breadcrumb/header region and divider edge—not a thick decorative stripe.
- **Inspector:** `272–320px` wide, right-docked, translucent at its outer shell, with stable inset surfaces for previews and editable permission controls.
- **Transfer panel:** floats over the panes in the notification corner of the workspace (right by default, left from Settings › Appearance), inset `12px`, with `14px` corners and popover lift. Open it is up to `480px` wide with a job list that grows to fit its jobs and scrolls only once the panel would reach the toolbar; collapsed it is a `40px` summary card about `352px` wide. It never dims or blocks the panes. Its shell uses glass; progress rows use stable surfaces. Toasts and the recovery notice stack above it in the shared corner.
- **Dialogs and connection forms:** compact and centered, with label/control alignment maintained. Destructive decisions keep the action nearest the consequence and visually separate Cancel.
- **Settings:** retain the in-app modal, searchable sidebar, and eight categories: General, Appearance, Favorites, Transfers, Keybindings, Updates, Advanced, and About. The right side uses grouped settings surfaces.

Use a `4px` base spacing unit. Routine gaps are `8px` and `12px`; region padding is `12–16px`; major panel transitions use `20–24px`. Dense file rows target `26–28px`. Controls target `28px`, growing to `32px` only when the interaction benefits from a larger hit area. Minimum pointer targets remain `28px`; keyboard access is mandatory for all compact controls.

At narrower window widths, preserve the two-pane task until each pane would become unusable. Then allow the sidebar and inspector to collapse before altering the dual-pane workspace. Do not convert the desktop app into a stacked mobile layout.

## Elevation & Depth

Depth is a hybrid of macOS material, tonal layering, and restrained ambient shadows. Large workspace regions are flat and joined. Floating depth is reserved for content that temporarily sits above the workspace.

### Shadow Vocabulary

- **Glass edge** (`inset 0 1px 0 rgba(255,255,255,0.08)` dark; `inset 0 1px 0 rgba(255,255,255,0.72)` light): catches the top edge of translucent chrome.
- **Popover lift** (`0 12px 36px rgba(0,0,0,0.24), 0 2px 8px rgba(0,0,0,0.16)`): menus, tooltips, popovers, and transient pickers.
- **Dialog lift** (`0 24px 64px rgba(0,0,0,0.32), 0 4px 16px rgba(0,0,0,0.18)`): modal decisions only.

Glass uses `backdrop-filter: blur(24px) saturate(160%)` as the CSS fallback. On supported macOS Electron windows, prefer native vibrancy or under-window material for structural regions. When Reduce Transparency is enabled or backdrop filtering is unavailable, replace glass with an opaque neutral surface and retain the same borders and hierarchy.

**The Flat Work Rule.** Operational content stays flat at rest. Hover and selection change tone; they do not lift file rows or transform them into cards.

## Shapes

The form language is softly machined: continuous macOS curves where available, modest radii at work density, and capsules only for genuinely capsule-shaped controls.

- `5px`: tiny icon wells, inline rename fields, keycaps, and compact status affordances.
- `8px`: buttons, inputs, sidebar selection, rows with a bounded background, and tool groups.
- `10px`: grouped setting rows and larger controls.
- `14px`: popovers and compact panels.
- `18px`: dialogs and prominent glass containers.
- Full capsule: segmented controls, connection chips, and compact status pills only.

One-pixel hairlines define joined regions. Avoid double borders where two panels meet. Never round the inner edges of panes that share a divider.

## Components

### Buttons

- **Shape:** `8px` radius, `28px` standard height, `32px` when a larger pointer target is justified.
- **Primary:** system blue fill, white text, medium weight, no gradient, and only one primary action per decision region.
- **Secondary:** glass or neutral fill with a hairline; it must remain visible on both the window backdrop and stable content surfaces.
- **Ghost / toolbar:** transparent at rest; a compact rounded hover well appears on hover or keyboard focus.
- **Hover / Focus:** modest tonal change. Keyboard focus uses a crisp two-layer blue ring and never relies on color alone.
- **Active:** scales to `0.97` with a slight darkening, resetting on release; per the motion spec, no `translateY` and no elastic overshoot.

### Navigation

- The main sidebar uses `28–30px` rows, `8px` radius, `16px` icons, and a low-contrast selected fill plus blue icon/focus cue.
- Section labels are quiet `11px` labels with normal capitalization. Keep their spacing more prominent than their letter spacing.
- Favorites preserve user color dots; connection health is a separate semantic indicator.
- Keep the sidebar footer inside the same focus cycle as the navigation. The update control is always focusable, even while `aria-disabled` for checking or opening the installer, so its tooltip and state remain reachable from the keyboard.
- The VS Code reference informs panel discipline and resizability. Do not add an activity rail, editor tabs, or unrelated IDE chrome unless a future feature requires that information architecture.

### File Rows and Pane Chrome

- File rows remain flat, compact, and virtualized. Folder/file icons are `16px`; names truncate; metadata uses tabular numerals.
- Active selection uses blue with high-contrast text. Inactive selection uses a neutral fill so pane focus is unmistakable.
- Column headers use stable surfaces, hairline separation, and visible sort direction.
- Breadcrumbs are text-first. Each segment gets a subtle hover well; path editing becomes a native compact field in place.
- The active pane treatment belongs to its header/border system, not a floating card outline.

### Cards / Containers

- Cards are not the default layout primitive. Use grouped containers only for Settings groups, empty-state actions, previews, and logically bounded inspector regions.
- **Corner Style:** `10–14px` depending on scale.
- **Background:** stable neutral for operational data; glass only for structural shell regions.
- **Border:** one hairline with optional inner glass edge.
- **Internal Padding:** `12–16px`.

### Inputs / Fields

- **Style:** `28px` high, `8px` radius, neutral or lightly translucent fill, one hairline, and `9px` horizontal padding.
- **Focus:** blue border plus a low-opacity outer ring. Never add a large glow.
- **Error:** destructive border and concise inline message; preserve typed values.
- **Disabled:** lower contrast but still legible; do not use blur.
- Search-style fields may be capsule-like only when the role is global filtering, not ordinary data entry.

### Switches, Segmented Controls, and Chips

- Use macOS proportions and state logic. Switches communicate binary settings; segmented controls switch among peer modes; neither substitutes for an action button.
- Connection chips are compact capsules containing server identity and status. Disconnect remains a distinct, clearly labeled control.
- Keycaps use the mono stack, a subtle recessed fill, `5px` radius, and tabular alignment.

### Dialogs, Popovers, and Menus

- Dialogs use an `18px` continuous corner, glass or vibrancy shell, strong text contrast, and restrained dialog lift.
- Popovers and menus use `14px` corners, glass material, `6–8px` internal padding, and native-feeling row density.
- Host-key changes, deletes, overwrite conflicts, and other consequential choices must preserve Crane's explicit safety copy and semantic colors.
- Backdrops dim and gently desaturate the workspace; they do not blur it beyond recognition.

### Inspector and Transfer Queue

- The inspector reads as a docked utility region. Preview content sits on a stable inset surface; paths and permissions use mono typography where useful.
- The transfer queue favors scanability: label, state, rate, byte progress, file count, and actions align consistently across jobs.
- Progress bars are thin and quiet at rest. Blue is active, green is verified complete, red is failed, and paused states become neutral rather than yellow unless attention is required.

### Motion

Motion explains state or spatial continuity: panel reveal, selection movement, transfer progress, connection status, and mode change. Never animate routine file-row entry. Respect Reduce Motion by removing transforms and using immediate or short opacity/state changes.

Exception, user-requested: the sidebar Update button's refresh icon rotates (1 s per turn, linear) only while a user-started check runs (at least 2 s, ending on a whole turn; an update found stops it at once). Reduce Motion replaces the rotation with a static dim. No other spinners.

#### Timing

- Use `140ms` for hover/focus color changes, `180ms` as the default for dropdowns, popovers, and menus (`150–250ms` allowed), and `240ms` for sidebar, inspector, and transfer panel transitions entering.
- Exits are about 20% shorter than their entrances: a `240ms` panel entrance leaves in roughly `190ms`; an `180ms` popover leaves in roughly `145ms`.
- Stagger list rows by `30ms` when the whole list animates in — initial load, refresh, or filtered results. Individual rows never animate during scrolling or incremental updates.

#### Easing and choreography

- Entrances ease out. Movements that stay onscreen (paging, expansion, repositioning, panel slides) ease in and out.
- Larger transitions stagger when their details settle: the container arrives first, and its contents follow in sequence rather than settling all at once.
- Popovers, menus, and other transient surfaces begin at scale `0.95` and transition in from the control that opened them — never from the center of the screen, and never as a plain center fade. Exits return to that same trigger.
- Objects that travel across the screen (shared elements, a pane's content relocating) follow gentle arcs, not straight lines.
- New and old states overlap during a transition: outgoing content stays visible while the incoming state takes over. Use masks — a wipe or gradient reveal — for region reveals and color changes rather than abrupt swaps.
- Icons that change meaning crossfade with a slight scale and blur instead of a hard swap.
- A brief pulse confirms success, such as a Verified Green pulse on a completed transfer. Pulses are reserved for positive confirmation, never decoration.

#### Direct manipulation and shared identity

- Primary buttons scale to `0.97` while pressed, paired with a slight darkening. They do not translate. This replaces the earlier `translateY(1px)` treatment.
- Switch knobs stretch up to 12% in their direction of travel while animating between stops.
- Draggable bounds rubber band past their limit and settle back. Overshooting springs are reserved for direct manipulation; everyday UI transitions use no spring overshoot.
- Elements that persist across locations — a connection chip moving from the sidebar to the titlebar, a file preview opening in the inspector — share the same layout ID so they travel as one object instead of disappearing and reappearing.
- Don't tween a hand-held animation: when express motion is authored keyframe-by-keyframe, present it as authored rather than interpolating additional frames into it.

## Do's and Don'ts

### Do:

- **Do** preserve the dual-pane task model, dense file rows, keyboard conventions, and explicit safety states.
- **Do** use liquid glass to distinguish chrome from work, with opaque fallbacks for Reduce Transparency.
- **Do** make dark and light appearances equally intentional and follow the system by default.
- **Do** borrow Raycast's polish, Apple's material logic, and VS Code's workspace discipline while keeping Crane's own structure and terminology.
- **Do** test text, icons, focus rings, and semantic states over every material they can actually appear on.
- **Do** keep resize behavior, minimum region widths, truncation, long paths, large file counts, disconnected states, and transfer failures in the design contract.

### Don't:

- **Don't** put glass behind dense file data, long text, or editable forms when it harms legibility.
- **Don't** turn panes, rows, or settings into a field of disconnected floating cards.
- **Don't** add an activity rail, tabs, search, AI features, account features, or other content merely because a reference product contains them.
- **Don't** imitate Raycast's exact navigation, icons, spacing, or copy; the references set craft and material standards, not product structure.
- **Don't** use oversized controls, wide marketing whitespace, glowing neon edges, or decorative gradients.
- **Don't** communicate active pane, selection, warning, or transfer state through color alone.
