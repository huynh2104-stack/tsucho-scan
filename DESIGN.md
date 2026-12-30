---
name: 通帳スキャン (Tsucho Scan) web app
description: A passbook on a paper desk. Black ink, brown form lines, one vermilion button for the next step, and a balance chain that a seal closes.
colors:
  page: "#eeeeea"
  card: "#fcfcfa"
  card-2: "#f5f5f1"
  card-3: "#e6e6df"
  band: "#faf8f5"
  ink: "#1c1d1f"
  ink-2: "#47484b"
  ink-3: "#616266"
  rule: "#cbcac2"
  rule-2: "#e0dfd8"
  form: "#8a6559"
  form-rule: "#e2d8d1"
  form-line: "#b99e93"
  shell: "#eeeeea"
  shell-2: "#f7f7f3"
  shell-3: "#d2d1c8"
  shell-rule: "#c3c2b9"
  bench: "#dddcd4"
  accent: "#1c1d1f"
  accent-pale: "#efeadf"
  accent-ink: "#fcfcfa"
  primary: "#bf3a2b"
  primary-hover: "#a33022"
  primary-ink: "#ffffff"
  head: "#f4eee9"
  head-ink: "#6d4a3e"
  shu-pale: "#fae9e5"
  mark: "#c8321f"
  warn-bg: "#fff2cc"
  warn-ink: "#6b4a00"
  warn-edge: "#dfba5c"
  ok-bg: "#c6efce"
  ok-ink: "#17532f"
  ok-edge: "#8ccba0"
  out-ink: "#8e2f22"
typography:
  display:
    fontFamily: "Shippori Mincho, Hiragino Mincho ProN, Yu Mincho, serif"
    fontSize: "36px"
    fontWeight: 600
    lineHeight: 1.4
  headline:
    fontFamily: "Shippori Mincho, Hiragino Mincho ProN, Yu Mincho, serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.4
  title:
    fontFamily: "Shippori Mincho, Hiragino Mincho ProN, Yu Mincho, serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "BIZ UDPGothic, Yu Gothic UI, Hiragino Kaku Gothic ProN, Noto Sans JP, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "BIZ UDPGothic, Yu Gothic UI, Hiragino Kaku Gothic ProN, Noto Sans JP, sans-serif"
    fontSize: "12px"
    fontWeight: 700
    lineHeight: 1.2
  data:
    fontFamily: "Noto Sans JP, Yu Gothic UI, Hiragino Kaku Gothic ProN, Consolas, monospace"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1
    letterSpacing: "0"
    fontFeature: "tabular-nums lining-nums"
  data-hero:
    fontFamily: "Noto Sans JP, Yu Gothic UI, Hiragino Kaku Gothic ProN, Consolas, monospace"
    fontSize: "28px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0"
    fontFeature: "tabular-nums lining-nums"
rounded:
  xs: "2px"
  md: "3px"
  xl: "4px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "20px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-ink}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "34px"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-ink:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-ink}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "34px"
  button-quiet:
    backgroundColor: "{colors.card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "34px"
  field:
    backgroundColor: "{colors.card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "36px"
  tag-warn:
    backgroundColor: "{colors.warn-bg}"
    textColor: "{colors.warn-ink}"
    rounded: "{rounded.xs}"
    padding: "0 6px"
    height: "22px"
  tag-ok:
    backgroundColor: "{colors.ok-bg}"
    textColor: "{colors.ok-ink}"
    rounded: "{rounded.xs}"
    padding: "0 6px"
    height: "22px"
  ledger-head:
    backgroundColor: "{colors.head}"
    textColor: "{colors.head-ink}"
    typography: "{typography.label}"
    height: "30px"
  ledger-row:
    backgroundColor: "{colors.card}"
    textColor: "{colors.ink}"
    typography: "{typography.data}"
    height: "36px"
  dialog:
    backgroundColor: "{colors.card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    padding: "16px 20px"
---

# Design System: 通帳スキャン web app

## Overview

**Creative North Star: "The Passbook on the Desk"**

The app shares one world with the landing page (tsucho-scan.com): warm grey paper, black ink, the brown form lines printed inside a Japanese passbook, a Mincho face for titles, and one vermilion. The earlier cobalt/navy world was replaced on 2026-12-30 because the owner found it generic ("looks AI-made"); do not bring it back.

The world lends type, palette, density and one signature move. Navigation and controls stay ordinary, so an accountant never has to learn the chrome.

The signature move is the balance chain: one vertical line runs down the ledger, each row hangs a node from it, and a broken link stands open as a hollow vermilion ring. A person closes it with a 検 seal. The same chain continues through the page rail, the ledger, the phone ledger, the sheet joins and quick review.

**Key Characteristics:**
- One vermilion button per screen: the next step. Everything else is ink or paper.
- Yellow and green mean what they mean in the Excel export.
- Light by default for everyone (older eyes, office daylight). Dark is a full re-tone chosen in settings.
- Digits never truncate. Every size multiplies by `--fs` (1, 1.15, 1.3).
- The phone is its own layout, not a squeezed desktop.

## Colors

All values are CSS custom properties in `web/src/app/globals.css`, re-defined under `[data-theme="dark"]`. The frontmatter holds the light values.

- **Paper** (`--page` #eeeeea) for the page, rail and top bar; **Fresh Sheet** (`--card` #fcfcfa) for the ledger, dialogs and fields; **Desk** (`--bench` #dddcd4) under the photo.
- **Ink** (`--ink`, `--accent` #1c1d1f): text, focus, selection, ordinary confirm buttons (`.btn-ink`).
- **Vermilion** (`--primary` #bf3a2b): the next-step button, the brand mark, the seal, a broken link, delete.
- **Form Brown** (`--form` #8a6559, `--form-line`, `--form-rule`, `--head`): the printed parts of the passbook. Table head, column rules, double rules, chain.
- **Needs-Look Yellow** (#fff2cc) equals the UNCERTAIN fill in Excel. **Machine-Fixed Green** (#c6efce) equals FIXED_FILL.
- **Photo mark** (`--mark` #c8321f): lines drawn on the photo. The photo does not change with the theme, so neither does this.

### Named Rules
**The One Next Step Rule.** A screen shows one filled vermilion button, and it is what the user should do next. Other confirmations use ink. While a photo tool is open the next-step bar hides.

**The Excel Parity Rule.** Do not reuse yellow and green for generic messages, and do not re-tint them.

**The Paid Scan Rule.** The next-step button never offers to re-read a page that already has a result: a re-read costs an AI call. "Quét lại" lives in the yellow stale banner, pressed on purpose.

## Typography

**Titles:** Shippori Mincho 600 (`font-disp`); Newsreader for Vietnamese and English. Page titles, dialog titles, case names, bank names. Never for controls, labels or amounts.
**UI:** BIZ UDPGothic; Be Vietnam Pro leads for `html:lang(vi)`.
**Data:** Noto Sans JP with tabular lining numerals (`.num`, `.tnum`).
**Seal glyph:** Shippori Antique, only inside the seal.

Steps are `t12 t13 t14 t15 t16 t18 t20 t22 t24 t28 t36`, each `calc(Npx * var(--fs))`. 12px is the floor; the one exception is the six photo-tool labels, 11px below 390px wide so that they are not cut.

### Named Rules
**The Column Stays Straight Rule.** Any figure uses `.num` or `.tnum`.

**The Column Names Stay Japanese Rule.** 摘要, 差引残高, お預り金額 and their siblings stay Japanese in every language, with a small gloss beside them.

## Layout

### Desktop (from 1024px)
Page rail | photo desk | 1px splitter | ledger. The ledger takes 62% of the remainder by default, never less than 620px times `--fs`; the desk keeps 220px. The top bar is 52px. Zoom controls sit in the caption line under the photo, never floating over it: a floating column covered the last rows of the page.

Ledger columns widen to the longest string present, so no digit is cut. Optional columns shrink first, then the table scrolls inside its frame with the 行 and action columns pinned.

### Narrow (below 1024px)
One pane at a time: ページ, 画像, 明細, switched by three labelled tabs at the bottom. Above the tabs sits the next-step bar (`PhoneDock`): scan, then review, then export.

- First screen: the passbook in a viewfinder, then 撮影する, ファイルを選択, サンプル.
- Photo tools are six labelled buttons under the photo. Crop, straighten and adjust each end in a やめる / 適用 row and close when applied.
- The magnifier appears only when a row is selected.
- Finishing a scan opens the table.
- The guide is a separate 5-step version and never opens by itself.

### Phone (below 640px)
The table becomes `PhoneLedger`: two lines per row (what and how much; when and the balance), signed amounts, the chain on the left. If 摘要 is blank, 区分 stands in as the title. Tapping a row opens `RowSheet`, a bottom sheet with the photo strip, the arithmetic, suggestions and fields. Quick review is full-screen.

Touch targets are 44px; 36px is allowed for a segmented control and one-line toggles.

## Elevation & Depth

Flat, with ply. Tables, rows, rail and desk have no shadow. `--shadow-ply` is a chip on a tray or a paper on the desk; `--shadow-lift` is for dialogs, sheets and menus.

**The No-Shift Rule.** Focus, selection and hover actions occupy their space or draw inside the cell. Revealing them never moves a neighbour.

## Shapes

2px for tags and segments, 3px for buttons, fields and sheets, 4px for dialogs. The circle is reserved for chain nodes, counters and the seal. Tables are ruled, not boxed; a brown double rule separates the head as in a real passbook. The seal is a vermilion ring with a Shippori Antique glyph (検; 無 on the 404 page), tilted like a hand stamp.

## Components

- **Buttons:** `.btn-primary` (vermilion, next step), `.btn-ink` (ordinary confirm), `.btn-quiet` (sheet fill, rule border), `.btn-ghost`, `.btn-danger` / `.btn-danger-solid`. 34px, 44px and up on narrow screens. Active presses down 1px.
- **Fields:** 36px, sheet fill, rule border, ink focus. 44px and 16px text on narrow screens, so iOS does not zoom in.
- **Tags:** flat 22px chips: neutral, warn, ok, shu.
- **Dialogs:** scrim, 4px sheet, Mincho title, scrolling body, tinted foot.
- **Balance chain:** `data-link` is `ok`, `open`, `sealed`, `note`, `first` or `last`; `data-gap` leaves a real gap at the break.
- **Quick review:** one flagged row, set like hand calculation, ending in a double rule and the difference.
- **Toasts:** state what just happened. If the machine learned something, the toast carries the action to forget it.
- **Empty and error states:** say what to do next. A rejected file is named, with the accepted formats.
- **Tab title:** follows the chosen language and names the open case. An unnamed case is called by its date, never "untitled".

## Do's and Don'ts

### Do:
- **Do** use `var(--...)` tokens and `text-t*` steps so dark theme and `--fs` work for free.
- **Do** check every screen at 360, 390, 820 and 1366px, and at `--fs` 1.3.
- **Do** put the thumb's next action at the bottom of the phone, with a label.
- **Do** keep every control reachable by keyboard on desktop (n/p, Ctrl+Enter, Ctrl+Z) and honour `prefers-reduced-motion`.

### Don't:
- **Don't** use navy, cobalt, gradients, glows, or cards inside cards.
- **Don't** put a second vermilion fill on a screen.
- **Don't** show an icon alone on a phone unless it is universal (close, back, next, undo, delete).
- **Don't** write desktop words on a phone (drag and drop, "on the left", shortcut keys).
- **Don't** use CSS `zoom`; the photo frame's pointer math depends on real rects.
- **Don't** put a coloured bar on the side of a box, or a small capitals label above a title.
- **Don't** claim more than the product proves: the chain proves arithmetic, not completeness or correct reading.
- **Don't** write client names, contact names or real account numbers in sample data, copy or comments (the repository is public).
