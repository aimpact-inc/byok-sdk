# BYOK Bots Desktop UI — Design Standards (`nsh-app`)

This document defines the design system for the NSH Mixed desktop frontend of `examples/desktop-bot-app` (`macOS`, `Windows`, `Linux`). It follows the NSH Design and Coding Guides (`nsh-design-guides`, `nsh`). Every control is a `src/ui` component of the app's shadcn/ui kit, specified in `src/ui/README.md`; this document holds the screen-level rules and the motion inventories.

## 0. The UI speaks for itself (owner 2026-12-11)

- **A control is an icon, a name and its state.** No description line under a switch, row or button. If it needs a sentence to be understood, redesign the control; never add the sentence.
- **No safety layer the owner did not ask for**: no confirmation card, second prompt or warning paragraph added "just in case".
- **A connector switch has one meaning everywhere**: on = the Bot uses it by itself; off = the owner does it by hand.
- **Before a screenshot ships**, cover every line of help text: if the screen is still clear, ship it; if not, change the design.

---

## 1. Target Platforms & Interaction Posture

- **Supported targets**: Desktop only — **macOS** (AppKit), **Windows**, **Linux** (GTK4). Mobile and TUI targets are out of scope for this app.
- **Window constraints**: Minimum comfortable content baseline `840 × 560` pt. The shell (§16) is a sidebar (`240` pt at first, dragged between `200` and `400`), the conversation (absorbs surplus, at least `400`), and an inspector (`360` pt at first, dragged between `320` and `960` so it holds a thread's whole conversation, owner 2026-12-08; its Widen button sets the widest the window allows and back) that collapses when the window narrows below `1100` pt. The columns are NSH `ResizablePanelGroup` panels (`App.tsx`); a drag of a column's inner edge resizes it, and the widths are kept on the device (`src/features/shell/paneWidths.ts`, `Storage` key `pane-widths`).
- **Input & focus**: Pointer and keyboard first.
  - Every clickable control shows an intentional hover wash and pressed response without layout shift.
  - Every focusable control shows shadcn/ui's focus ring (`focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50`, `focusRing` from the `src/ui` entry).
  - Default cursor on buttons (never `cursor-pointer` on application action buttons); `cursor-pointer` is reserved strictly for URL links.
  - Dialogs, alert dialogs, sheets, menus, and popovers dismiss on `Escape` and manage focus cleanly.
- **Desktop density scale**: shadcn/ui's control sizes (`src/ui/README.md`): `Button` `xs` `24` pt, `sm` `32` pt,
  `default` `36` pt, `lg` `40` pt, icon buttons square at the same steps; `Input` and `Select` `36` pt (`sm` `32` pt);
  `14` pt text (`text-sm`), `16` pt icons (`size-4`). The shared `nsh-design` module supplies Lucide stroke icons
  and the underlying license notices. The app keeps two static SVGs in `assets/icons` for the brand-mark test fixture.
  `Icon` draws a vector as a template
  `Image` tinted by its control's text color, so an icon always takes the color of the label beside it (owner
  2026-12-05: text glyphs such as ⚙ were too small and blurry to read). Status marks inside text (`Badge`, runtime and
  task status) stay text glyphs: they are part of the label.
  - List rows (`Item`): `size="sm"` for dense lists, `default` for settings and resource rows.

---

## 2. Visual Language, Alignment & Geometry

- **One standard: shadcn/ui (owner 2026-12-05)**. Every control is a `src/ui` kit component with shadcn/ui's name,
  props, variants and classes (new-york v4) on the app's neutral white + ink palette with clay kept for accents
  (palette A, owner 2026-12-07; neutral base, light white and dark near-black, owner 2026-12-11; ink controls,
  owner 2026-12-21), with Lucide icons and bundled fonts (§4). `src/ui/README.md` is the kit's spec:
  its layers, the shadcn/ui mapping, the deviations NSH forces, and how to add a component. This document no longer
  restates component metrics; it records screen-level rules and motion.
- **Three layers**: `nsh/base` behavior → the kit in `src/ui/` (all color, radius, size and motion classes) → app
  components in `src/components/` and screens in `src/features/`, which compose the kit and add layout only. Status
  glyphs and copy are not tokens: a brand cannot change them, so a status stays legible after a recolor.
- **One look on every platform**: macOS, Windows and Linux draw the same tokens and recipes. The earlier iOS grouped
  palette and the Windows (Fluent) set (ADR-054 interim) are retired; the only platform difference in the kit is the
  Windows editable-text font (§4). Window chrome, menus and keycaps still follow the platform (`src/desktop.ts`, §20).
- **Cards**: the canvas is `bg-background`; grouped content sits on `Card` (`bg-card`, `border`, `rounded-xl`,
  `shadow-sm`); overlays (`Popover`, menus, `Select`, `Dialog`, `Sheet`, toasts) use `bg-popover` / `bg-background`
  with `border` and `shadow-md` / `shadow-lg`. Dark mode separates layers by the neutral steps (`background` `#0e0e0e`,
  `card` / `popover` `#1a1a19`, `secondary` / `muted` `#232322`) and solid `border` `#3a3a37`. Light `background` and
  `card` are both white, so a light card reads by its `border`.
- **Radius**: shadcn/ui's scale from `--radius` `0.625rem`: `rounded-sm` `6`, `rounded-md` `8` (controls, menu rows,
  tabs), `rounded-lg` `10` (dialogs, popovers, tab list), `rounded-xl` `14` (cards, the settings group);
  `rounded-2xl` for the chat composer and message bubbles; `rounded-full` for switches, badges, avatars, progress and
  the round Send / Stop.
- **Semantic spacing scale**: Use Tailwind spacing steps exclusively (`gap-0.5` = `2` pt, `gap-1` = `4` pt, `gap-2` =
  `8` pt, `gap-3` = `12` pt, `gap-4` = `16` pt, `gap-6` = `24` pt, `gap-8` = `32` pt). No arbitrary point classes
  (`p-[13px]`, `text-[15px]`) in components or pages.
- **Alignment spines**: Sibling sections share leading content insets (`p-6` page canvas, `p-4` card/panel padding).
  Form fields align along a consistent label -> control -> helper/error vertical spine (`Field`).
- **Fit at the minimum width**: Every row fits its card at the `840` pt minimum window. In a row of text next to
  actions or a badge, the text side takes `flex-1` (a text column also takes `min-w-0`) so its text wraps and the
  actions keep their natural width. A table column that holds a badge takes a fixed Tailwind width with `shrink-0`
  (`w-36 shrink-0`) on its header and on every cell, so the badge fits and the columns stay aligned.
- **UI layer isolation**: Feature screens and `App.tsx` compose exclusively from `src/ui/`, `src/components/` and
  layout primitives (`View`, `Text`, `Scroll`, `List`) from `"nsh"`. Pages never import `"nsh/base"` controls
  directly, never embed raw hex/RGB/HSL literals or palette classes (`bg-zinc-*`, `bg-blue-*`), never write arbitrary
  radius / font-size / color values (`rounded-[…]`, `text-[13px]`), never branch on `platform` for a look, and never
  invent one-off control heights or radii. `scripts/nsh.test.mjs` guards the literal forms.

---

## 3. Semantic Theme Tokens (`nsh.json` `"theme"`)

`nsh.json` `theme.cssVars` holds palette A under shadcn/ui's token names, plus the app's few extensions
(`link`, `progress`, `success`, `warning`, `bubble-user*`, `ai-narrative*`, `price-up` / `price-down`). The table and the reason for each
extension are in `src/ui/README.md` § Tokens; a downstream brand overrides values there and nowhere else. Appearance
defaults to `"system"` (`store.ts`) and switches only through `store.setAppearance` → NSH `setColorScheme(mode)`.
State never relies on color alone: every status pairs its color with a text label and a distinct glyph.

There is no `attention` token: an item that waits on the user uses `warning`. The `ai-narrative*` set (ADR-056 D9) is a
contract shared with downstream builds, which override only the values and meet the same gates;
`src/components/ai-narrative.tsx` is the only file that names it.

**Contrast gate**: `src/ui/theme.test.tsx` resolves the tokens in both appearances and fails when body text drops below
WCAG `4.5:1` (each surface's `-foreground` on it, `muted-foreground` on `background` / `card` / `popover` / `muted`, `link` on `background` / `card` / `popover`, the
filled `primary` / `secondary` / `accent` / `destructive` labels, the user bubble), when `success` / `warning` /
`destructive` text drops below `4.5:1` on `background`, `card` and its own `/15` badge tint, or when a non-text mark
(the AI rule on `ai-narrative` and `card`) drops below `3:1`. Palette A needs no accepted trade-off.

**Ink acts, clay marks.** `primary` is ink (near-white in dark): filled buttons, switches, checkboxes and selected
chips. Clay is `link` and what follows it: links, the focus ring, progress, unread marks, the first chart series and the
AI rule. A screen that needs the accent names one of those tokens, never `primary`, and a repeated row carries no accent.

---

## 4. Typography & CJK Invariant (ADR-052 D4)

- **Fonts (owner 2026-12-07, font B; 2026-12-09 "close to the Claude app")**: bundled with the app (`src/ui/README.md`
  § Fonts). UI text is Geist, then the Chinese sans of the app language's script, set once on the window root by
  `uiFont(appLocale())` and inherited. Display titles (dialogs, sheets, whole-window screens, the first-Bot page) take
  `SERIF` (`font-serif` = Source Serif 4 + Noto Serif SC, 思源宋体). The Bot's replies take `READING` (the UI sans, `15` pt,
  relaxed leading) through `MarkdownView reading`: an angular 宋体 clashes with the round message bubbles (owner
  2026-12-12), so nothing in the conversation is serif, its empty-chat line included. Title-bar headers and
  section heads stay in the sans, as the Claude app's chat title does. Serif comes in 500 and 600 only: no faux bold.
  Sizes follow shadcn/ui: `text-sm` body, controls and title-bar headers, `text-xs` captions and badges, `text-lg` and
  up display titles, `font-medium` labels, `font-semibold` section heads.
- **Monospace**: Used only for identifiers, bridge method names, shortcuts (`Kbd`), and `tabular-nums` aligned numbers
  (`font-mono`).
- **Windows CJK invariant**:
  - `nsh.json` `tailwind.fontFamily` defines `ui-hans` (Geist, PingFang SC, Microsoft YaHei UI, Noto Sans CJK SC) and
    `ui-hant` (the TC / JhengHei UI counterparts). `App.tsx` puts `uiFont(appLocale())` on the window root, and every
    text, `Input`, `Textarea` and `MarkdownView` inherits it, so Chinese never falls back to Windows `"Segoe UI"` tofu
    (`□□□□`) nor mixes JhengHei and YaHei inside one label. Feature screens never import raw `"nsh/base"` `Input` and
    never specify font families individually.
  - `src/ui/theme.test.tsx` holds the invariant: on Windows and macOS a text under each root class resolves to its
    list, CJK typed into `Input` round-trips, and `overlays.test.tsx` checks a dialog inherits the root's list.
    Headless tests cannot render at 150 % DPI or show glyphs, so tofu itself is checked only on a real Windows machine
    (`nsh test --target windows` screenshots).
- **No uppercase or expanded tracking on CJK labels**.

---

## 5. Motion Tokens & Policy

Motion explains state transitions without delaying immediate desktop actions:

| Token | Value | Use |
| --- | --- | --- |
| `instant` | `duration-100` (`~100–120ms`) | Hover wash, border/color state transition (`ease-out`) |
| `fast` | `duration-150` (`~150–180ms`) | Button press scale (`0.97`), icon button press (`0.95`), popup exit (`ease-in`) |
| `base` | `duration-200` (`~200–240ms`) | Toggle switch thumb slide, collapsible height reveal, overlay enter (`ease-out` / `ease-in-out`) |
| `slow` | `duration-300` (`~300–360ms`) | Dialog / Sheet presentation (`fade` + subtle scale/slide) |
| **Reduced motion** | `motion-reduce:*` & `reduceMotion()` | Transitions become instant; press scale clamps to `1.0`; collapsible `reveal` and continuous spinner animations pause or simplify cleanly. |

---

## 6. Motion Inventory — Foundations & Gallery Screen

Written before `src/ui/` implementation. Every state change on the Gallery screen accounts for tool, tokens, and `reduceMotion`:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Hover & press on `Button`, `Button` (`size="icon"`), `DropdownDropdownMenuItem` | Transition colors (`duration-100 ease-out`), press scale `active:scale-[0.97]` (`active:scale-[0.95]` on `Button` (`size="icon"`)) with `duration-150 ease-out` | `motion-reduce:transition-none motion-reduce:active:scale-100` |
| Glyph / label swap (Collapsible chevron, Copy/Submitted status, Spinner active) | Collapsible chevron & expand state swap cleanly; interactive state color fade `duration-150` | `motion-reduce:transition-none`; state remains explicit via label & symbol |
| Selection movement (`Tabs` Gallery appearance switcher and platform-look preview, `Switch` thumb, `Checkbox` tick) | Switch thumb `transition-transform duration-200 ease-in-out`; Tab/Checkbox state wash `duration-150`; a platform-look switch swaps radius classes in place with no transition (`none`), as an appearance switch does | `motion-reduce:transition-none` (thumb jumps cleanly to end state) |
| Content arriving or leaving (`Toast` banner, Host-state preview swap) | `Toast` enters/exits natively; Gallery list sections are static so no staggered wave needed (`none`) | Instant appearance/disappearance; state remains legible via text + glyph |
| Card opening or closing (`Dialog`, `Sheet`, `Popover`, `DropdownMenu`, `Tooltip`) | `Dialog` and `Sheet` share the kit's `ModalLayer`, whose layer (backdrop and panel) fades (`dialogAnimation()`); Popover/Menu/Tooltip share `duration-150` fade/scale popup chrome; menus leave at once (no exit transition), so a dialog a menu item opens takes the first Escape | `reduceMotion()` forces `animation="none"` on `Dialog`/`Sheet`; popups appear immediately |
| User-triggered layout change (`Collapsible` / `Collapsible` expand/collapse) | `Collapsible reveal={!reduceMotion()}` native clipped height spring | `reveal={false}` — expands/collapses immediately without height animation |
| Drag / swipe / throw | None (Foundations Gallery contains no draggable sliders/splitters/drawers) | N/A |
| Loading & progress (`Button loading`, `Spinner`, `Skeleton`) | Spinner shows visual + accessible loading status (`accessibilityState={{ busy: true }}`), `Skeleton` subtle muted bar | Continuous spin omitted/static indicator shown under `reduceMotion()`, busy state label preserved |
| Live / continuous updates | None in Gallery (live Host stream belongs to Shell/Conversation feature slices) | N/A |

---

## 7. Motion Inventory — Keys Screen (Slice 2)

Written before `KeysScreen.tsx` implementation. Every state transition accounts for tool, tokens, and `reduceMotion()`:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Stored provider row selection & hover wash (`keys.list`) | `Item` `motion.color` (`transition-colors duration-100 ease-out`) highlighting selected `bg-sidebar-accent` row | `motion-reduce:transition-none`; selection state stays explicit via `accessibilityState={{ selected }}` and trailing active indicator |
| Busy section lock during `keys.list` / `keys.submit` / post-receipt reload | `Button loading={busy()}` shows inline `Spinner` + `accessibilityState={{ busy: true }}`; fields disable immediately with `disabled:opacity-50` without layout shift | `motion-reduce:` stops continuous spin animation while preserving busy text & disabled state |
| Dynamic visible fields from `modelRouteView()` (vendor / auth / pi_model swaps) | Clean instant conditional mount (`<For>` / `<If>`) aligned along uniform `Field` vertical spine; zero jittery reflow | Identical instant mount/unmount; error and required markers stay explicit in text |
| Select dropdown open/close (`provider_kind`, `adapter`, `auth_mode`, `thinking_level`, `model`) | `Select` popup chrome uses `motion.popup` + `popupStarting` / `popupEnding` (`duration-150` fade/scale) | `motion-reduce:transition-none` — opens/closes immediately |
| Secret input clearing & submission feedback | Masked `Input` `motion.color`; secret signal clears synchronously before `keys.submit` FFI transfer; `Receipt` (`role="region"` + `accessibilityLiveRegion="polite"`) or `RefusalNote` (`role="alert"`) appears cleanly in-flow | `motion-reduce:transition-none`; secret-free receipt and typed refusal code appear immediately |
| `ReplaceKeyForm` mount when editing `auth_mode !== "none"` stored profile | Conditional card section for stored-profile credential replacement + `configuration_pending` `Badge` (`warning` symbol + label) | Instant show/hide; status relies on explicit label & symbol, never color alone |
| Remove provider (#2840) while editing a stored profile | A card section with a `destructive` Remove provider… button; it opens an `alertdialog` (kit `Dialog`) that says the profile and its API key leave this device and that Bots on its model need another model, and opens on Keep provider. Remove sends `keys.submit` `{ op: "remove", profileRef }` under the section lock; a refusal stays in the dialog as `role="alert"` text; the list reloads either way | Dialog layer fade only; instant under `motion-reduce:` |

---

## 8. Motion Inventory — Shell & Recovery (Slice 3)

Written before Slice 3 implementation. Every state change across workspace navigation, Host supervision, recovery dialogs, tray/window lifecycle, and login item toggles accounts for tool, tokens, and `reduceMotion()`:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Shell navigation (Bot list, settings mode, inspector) | See §16; the workspace sections and their `mod+1..4` shortcuts are gone | See §16 |
| Toast notices (Keys save receipt or refusal, Gallery demos) | `Toaster` stacks up to four `Toast`s bottom-right with `closeOnEscape={false}`; each enters and leaves with `motion.popup` (`duration-150 ease-out`) from `popupStarting` to `popupEnding` (`opacity-0 scale-95`), auto-dismisses after 5s (paused while hovered/expanded) or via its Dismiss button, and never intercepts Escape from open dialogs | `motion-reduce:transition-none`; a toast appears and leaves at once, its tone stays explicit via icon and title |
| Live Host status transitions (`HostStatus`) | Semantic host-state token color on a distinct symbol (`◐`/`●`/`↻`/`■`/`▲`) + muted label; Gallery previews write to an isolated preview signal so live `hostReady()` is unaffected | Instant swap without color transition; non-color symbol & label always shown |
| Recovery actions (`RecoveryPanel` on the Host state screen, §18), `Dialog` confirmations, and diagnostics export | `Dialog` (`role="alertdialog"`, `animation={dialogAnimation()}`) handles Escape dismissal and returns focus to the action that opened it; shared `recoveryBusy` (and, for the diagnostics export, quitting) disables actions without layout shift; diagnostics output (stopped Host only: a failed Host has exited, so the screen offers Try again) announces via `accessibilityLiveRegion="polite"` | `dialogAnimation()` resolves to `"none"`; status & refusal text appears immediately |
| Restart Host from the Host state screen's Try again, application menu, or its `mod+shift+r` shortcut | No animation: every entry calls the guarded store `restartHost()`; the menu item and its shortcut disable on the shared quitting / recovery-busy / starting predicate; Try again shows `Button loading` while the restart runs | Spinner stops under `motion-reduce:`; busy and disabled states stay explicit |
| Tray menu, close-to-tray hide, and `reopen` / `secondInstance` show | Window hides in place (`closeOnPress: false` -> `win.hide()`) and restores via unified store `showMainWindow()`, preserving mounted UI state & in-flight locks | Identical instant hide/show window transitions |
| Login item toggle (`settings.loginItem` / `settings.setLoginItem`) | `Switch` thumb `motion.thumb` (`transition-transform duration-200 ease-in-out`) reflects OS-authoritative state after bridge resolution; Linux displays explicit unsupported notice | `motion-reduce:transition-none`; switch state jumps cleanly to resolved OS boolean |

---

## 9. Motion Inventory — Conversation Workspace (Slice 4)

Written before `src/features/conversation/` implementation. Every state change in the bot rail, profile editor, transcript, and composer accounts for tool, tokens, and `reduceMotion()`:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Bot rail selection & hover wash | `Item` `motion.color` (`duration-100 ease-out`) on the selected `bg-sidebar-accent` row; the selected Bot's conversation swaps in only once its own `board.view` read lands (no stale transcript under the new header) | `motion-reduce:transition-none`; selection stays explicit via `accessibilityState={{ selected }}` |
| Bot state badge changes (`Idle`, `Working`, `Waiting for you`, `Profile updating`, `Runtime unavailable`, `Archived`) | `Badge` pill swap: semantic tone plus symbol and label, so state never relies on color alone | Instant swap; symbol and label always shown |
| New Bot | Opens the New Bot sheet over the conversation, which stays mounted under it (§14) | See §14 |
| Edit Bot | Opens the Bot's settings tab in the right panel (§14a); the conversation stays as it is | Instant tab swap |
| Streaming reply (`working` row draft) | `MarkdownView streaming` (`TextView` `options={{ streaming: true }}`): only changed blocks re-render, with a static `▍` caret after the last block; no fade or typewriter effect | Same: text appears as it arrives; the caret is static, never blinking |
| New rows and row updates in the transcript | `List` keyed by the Host's stable item keys (`e<seq>` / `t<turnId>` / `q<questionId>` / `w<widgetId>`; a widget's new rev replaces its card in place under the same key), `alignment="bottom"`, `initialScrollAtEnd`, and `maintainVisibleContentPosition` so streaming text and new messages keep the reading position; rows insert without enter animation | No animation either way; scroll position rules are unchanged |
| Folded history toggle (rows above the latest clear) | `Button` label swap (`Show N earlier messages` / `Hide N earlier messages`); the open state lives in the store per Bot, so switching Bots or sections keeps it; a Bot that leaves the Host's snapshot drops it | Instant show/hide of the folded rows |
| Answer | `Button loading` while the command runs; a failed command shows `role="alert"` text in flow without layout shift of the controls | Spinner stops under `motion-reduce:`; busy and disabled states stay explicit |
| Send ⇄ Stop, Clear context | See §19 (#2697): one round composer button; Clear context lives in the header More menu (§16) | See §19 |
| `board.view` failure | The last snapshot stays on screen; a `role="alert"` banner with Retry appears above it | Instant appearance |
| Drag / swipe / throw | None in this workspace | N/A |

---

## 10. Motion Inventory — Activity & Settings (Slice 5)

Written before `src/features/activity/` and `src/features/settings/` implementation. Every state change in the activity cards, approval decisions, device facts, and which AI tidies the memory accounts for tool, tokens, and `reduceMotion()`:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Activity cards arriving, updating, or leaving (`activity.cards` on section entry, each Host state hint, Retry, and after a decision) | `List` (`viewport="parent"`) keyed by `taskId`; each recycled cell mounts its card by the current `taskId`, so a reused cell carries no state of the card it showed before; rows insert and update without enter animation | No animation either way; content is the same |
| Card timeline expand/collapse | `Collapsible` (`Collapsible reveal={!reduceMotion()}`); the expanded set lives in the store by `taskId`, so a reload, a recycled cell, or a section switch keeps it | `reveal={false}`: expands and collapses at once |
| Approval status changes (`pending` → `approved` / `rejected`, by either entry) | `Badge` pill swap: semantic tone plus symbol (`◐` / `✓` / `✕`) and label, so status never relies on color alone; a pending approval sits outside the `Collapsible`, so it shows while the card is folded | Instant swap; symbol and label always shown |
| Approve / Reject confirmation | Native `confirmAlert` (`AlertDialog`, the OS alert dialog): the platform presents it, moves focus in and back, and Escape cancels it (`closeOnEscape`) | The OS alert follows the system's reduced-motion setting |
| Approve / Reject running and its result | `Button loading` while the decision runs (both buttons disabled); a Host refusal (a stale approval included) shows `role="alert"` text in flow and the cards reload to the decided state | Spinner stops under `motion-reduce:`; busy and disabled states stay explicit |
| `activity.cards` failure | A `role="alert"` banner with Retry replaces the list; no stale cards stay on screen | Instant appearance |
| Settings load and Refresh (`settings.device`, `settings.get`) | Loads only when the section shows, or on Device's Refresh; `Button loading` on Refresh; device facts, runtimes, and doctor checks swap in at once when the read lands | Spinner stops under `motion-reduce:`; content appears at once |
| Runtime and health check status | See §21: `runtimeStatus.ts` glyph + label, `quiet` unless the status waits on the user | Instant swap; symbol and label always shown |
| Which AI tidies (`settings-dreaming-model`) | The kit `Select` (Each Bot's own AI, then the models under their agent), with its own popup motion. Whether a Bot tidies its memory, and when, is in the Bot's settings (§14a) | The popup opens and closes at once |
| Saving which AI tidies | Each change saves at once through `settings.setDreaming` (no Save button); the control disables until it settles, and a section switch remounts Settings with a read that waits for the save; the status line (polite live region) reads Saving…, then Saved; a refused save puts the control back and shows `role="alert"` text | Status text appears at once |
| Diagnostics export while the Host is not running | The button disables and a muted note explains why, in flow without layout shift | Identical |
| Drag / swipe / throw | None in these workspaces | N/A |

## 11. Language

Settings › General uses the shared Select. The current choice remains selected as the renderer updates in place,
with the native Select focus and keyboard behavior. The change has no added motion. Language names use their own
scripts so the setting remains usable in every locale. Status rows retain glyphs and use translated labels. The
sidebar and fact columns size proportionally, and action rows can wrap. Every text, Inputs and Textareas included,
takes the root's `uiFont` for the selected language (`font-ui-hans` / `font-ui-hant`).

---

## 12. Motion Inventory — Conversation Widget Cards (#2555)

Written before the widget renderer, which now draws through gen-ui NSH in `src/features/conversation/genui/`. It covers the read-only cards (S1) and the `choice`, `form` and `confirm_action` cards (S2); the polish of #2702 (owner decisions D11 and D12 on #2694) was written here before its code. Every state change accounts for tool, tokens, and reduced motion.

- **Card anatomy**: a `Card` (`rounded-xl`, `border`): a two-line header (title, then code and as-of), a body of one fixed height per component, a notice line that keeps its height when it is blank, and a footer under a `border` hairline (`Separator tone="subtle"`). The footer holds only Expand, at its end: no tool or source name (owner 2026-12-11). Every card, `upgrade_required` included, has Expand.
- **Detail panel**: one header row (title and as-of line, then Close at its end in the inspector), the Chart / Data tabs (`Chart` only for a finance widget), and the content. No Technical details and no kind label: ids, revs, component ids and spec versions show nowhere (owner 2026-12-11). It opens in the inspector column when the window is at least `1100` pt wide (`store.ts` `widgetDetail()`, whose `itemKey` names a widget `w<n>` or a report `r<n>` (§22); the inspector shows it in a document tab of its own (§23); it opens a closed inspector, and closing the last document returns the inspector to the tab it showed before, or closes it again), and in a right `Sheet` when the window is narrower. Closing either gives the focus back to the card's Expand button (`RestoreFocus`). An inspector command that replaces the panel in the inspector column (`mod+alt+1..3`, `mod+alt+i`, Hide Inspector) unmounts the control that had the focus, so while the focus is inside the panel (the pane's `onFocusIn` / `onFocusOut`) it moves the focus through the same close as Close (`store.ts` `endWidgetDetail()`): a tab switch (`mod+alt+1..3`) gives it to the newly selected tab in the inspector's tab list, as a tab list does (ARIA tabs pattern; the tab claims it once it mounts, `claimInspectorTabFocus`), and closing the inspector (`mod+alt+i`, Hide Inspector) gives it back to the card's Expand button. Pressed with the focus elsewhere (the message field, the Bot list), the command leaves the focus where it is.
- **`upgrade_required`**: the body says "This widget needs a newer version of {app}." with a "Check for updates…" button that opens Settings › Updates (`openSettings("updates")`); the notice line stays "Update the app to see this widget."

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Card state changes (`ready`, `partial`, `empty`, `degraded`, `failed`, `upgrade_required`) | Instant swap inside a body of one fixed height per component and a notice line that keeps its height when it is blank, so the card keeps its height; every notice is text, never color alone | Identical |
| A newer rev replaces the card's content | Instant: the body is drawn again for the new rev, which also clears a failed drawing. While each rev stays a supported card, the header, the footer and the Expand button stay mounted; a change to or from `upgrade_required` replaces the whole card | Identical |
| `Progress` value changes | Instant: the indicator takes its new width with the new rev, and the percentage is always shown as text | Identical |
| `Progress` without a value (indeterminate) | The indicator keeps a fixed third of the track and pulses (`animate-pulse`); text says that the work is in progress | `motion-reduce:animate-none`: the indicator stays still, and the text stays |
| Tab selection in a `tabs` card | `Tabs` sliding `bg-background` thumb indicator and `TabsTrigger` `motion.color` (`duration-100 ease-out`); the blocks swap at once inside the fixed-height body | `motion-reduce:transition-none` on the label color; selection stays explicit via `accessibilityState={{ selected }}` and the semibold label |
| Expand and link hover, press and focus | `Button` `motion.press`; `LinkText` hover opacity; both show `FOCUS_RING_CLASS` | Button transitions and press scale are off; the link's hover change is instant |
| Detail panel opening or closing, window at least `1100` pt wide | Instant conditional mount in its document tab (§23), under the inspector's tab strip; an inspector that was closed mounts with it and the conversation column takes the width back in the same layout pass; no slide. The panel's Close button and its tab's ✕ close it, and another inspector tab, Hide Inspector or `mod+alt+i` hides it; the focus goes back to Expand after Close, and after Hide Inspector or `mod+alt+i` while it was inside the panel; after a tab switch while it was inside, it goes to the newly selected tab | Identical |
| Detail panel opening or closing, window narrower than `1100` pt | `Sheet` from the right, with Escape and backdrop dismissal | `dialogAnimation()` resolves to `"none"`: the `Sheet` appears and leaves at once |
| The window crosses `1100` pt while the detail panel is open | Instant: the panel moves between the inspector column and the `Sheet`, keeping its tab | Identical; the `Sheet` settles at once |
| Detail panel Chart / Data tab switch | `Tabs` sliding `bg-background` thumb indicator and `TabsTrigger` `motion.color`; the content swaps at once | `motion-reduce:transition-none`; selection stays explicit via `accessibilityState={{ selected }}` |
| "Check for updates…" on an `upgrade_required` card | `Button` `motion.press`; the window swaps instantly to Settings › Updates (one route, zero hidden trees) | Button press scale is off; the swap is instant |
| `choice` and `form` values change | `Checkbox` and `Switch` with their own `MOTION_CLASSES`; the `Select` popup uses `popupTransition`. A check mark, the thumb position or the chosen title shows the value, never color alone | Each control follows its own reduced-motion rule; the value changes at once |
| Submit becomes available or unavailable | Instant `disabled` style on `Button`, in a row that keeps its height in every state | Identical |
| A submission runs, fails or is accepted | Instant: the controls are disabled while it runs and after it is accepted. The values stay visible while it runs and after it fails; once it is accepted the store clears the draft, so the locked card shows its spec defaults (the item carries no submitted values). Submit shows its `loading` icon while it runs. The notice line shows "Submitting…", "✕" and the error, or "✓ Submitted", and is announced politely. The card keeps its height | Identical |
| Confirmation opens or closes | `Dialog role="alertdialog"` with `animation={dialogAnimation()}`. Cancel, the close button, Escape and the backdrop submit nothing. A newer rev closes it | `dialogAnimation()` resolves to `"none"`: the dialog appears and leaves at once |
| Drag / swipe / throw | None in these cards | N/A |

---

## 13. Motion Inventory — App Updates (Settings › Updates, #2677)

Covers `src/features/settings/UpdateSettings.tsx`, the sidebar's `src/features/shell/UpdateReadyNotice.tsx` and their backing `store.ts` updater state (`updateView()`, `autoUpdate()`). With **Update automatically** on (the default, #2929; ADR-052 revision 2026-12-08) `runAutoUpdate` checks and stages by itself 30 s after start, at once when the switch turns on, then every 4 hours; it skips while a step runs, an update is staged, the app quits or recovers, or an update failure stopped the app. Every other updater call runs only on an explicit button press (never on mount, a Host hint, or quit), and install always does. Once an update is staged, or found but only installable by hand, the sidebar shows `update-ready` above Usage (`rounded-lg border border-sidebar-border bg-background p-3`, a polite live region, instant mount): the version, one line, and `update-ready-install` (installs at once: the line already says work in progress stops) or `update-ready-link` (the release page). A refused step's text (`update-error`: the failure, then the repair, recovered or recovery-failed line) has one presentation, `UpdateFailure.tsx` `UpdateFailureText`, which this page and the Host state screen (§18) both mount. A failure whose recovery left the app stopped clears, with its recovery code, once the app runs again (§18), so this page then shows no Restart app either:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Status, update-available, failure, and manual download swaps (`update-none`, `update-available`, `update-error`, `update-repair`, `update-recovered`, `update-recovery-failed`, `update-manual-link` / `update-manual-text`) | Instant conditional `<If>` mounts inside `Card` (`testID="update-card"`) with zero enter/exit animation; `update-error` uses `role="alert"`; `ReleasePageLink` (`ReleasePageLink.tsx`, shared with the Host state screen, §18) mounts `LinkText` (`hover:opacity-80`, `cursor-pointer`) only when `parseAllowedExternalUrl` accepts `brand.releasePageUrl`, else plain text | Identical instant swap; status, repair, and recovery guidance remain explicit in text |
| Action button presses & busy states (`update-restart-host`, `update-download`, `update-install`, `update-discard`, `update-check`) | `Button` (`size="sm"`, `motion.press`) in a `flex-row flex-wrap items-center gap-2` row; `loading` matches active `"restart"`, `"stage"`, `"install"`, `"discard"`, or `"check"` step (inline `spinner` `Icon` + `busy={true}`) while `disabled` blocks concurrent presses (plus `isQuitting()` or `isRecoveryBusy()` on `update-restart-host` and `update-install`) without layout shift | `motion-reduce:transition-none motion-reduce:active:scale-100`; spinner motion stops while busy and disabled states stay explicit |
| Update automatically switch (`update-auto-switch`) and its save failure (`update-auto-error`, `role="alert"`) | kit `Switch` in a `Row` with label and description; the check hint under it reads "also checks by itself" while on | The switch thumb's slide follows the kit's reduced-motion rule |
| Install confirmation (`update-install-dialog`) | `Dialog` (`role="alertdialog"`, `animation={dialogAnimation()}`, `closeOnEscape`, `closeOnBackdropPress`); `update-install-cancel`, close, Escape, and backdrop dismiss without installing; `update-install-confirm` (disabled on `isQuitting()` or `isRecoveryBusy()`) closes the dialog and triggers `installUpdate()` | `dialogAnimation()` resolves to `"none"`: the alert dialog opens and closes at once |
| Drag / swipe / throw | None in Settings › Updates | N/A |

---

## 14. Motion Inventory — Bot Sheet (`ProfileEditor.tsx`, `BotMemoryPanel.tsx`, `BotToolsPanel.tsx`, `BotSkillsPicker.tsx`, #2699)

Written before the Bot sheet implementation. Since 2026-12-07 the sheet only creates Bots (editing moved to §14a). New Bot opens one modal sheet through `store.ts` `openBotSheet({ mode: "new" })`: the sidebar's `+` (`conv-new-bot`), File › New Bot… `mod+n`. A request while a sheet is open changes nothing. The sheet registers as an open overlay (`trackOverlay`, §16), so Escape closes it, or a popup over it, before Stop Turn sees the key. `nsh-design/src/sheet.tsx` `Dialog` is a fixed-size (`w-140 h-170`, capped by the window) centered panel at the card radius (`radiusClass("card")`) on `bg-background`, holding grouped `Card`s (the skills-unsupported callout is `Card tone="warning"`): title and close button, then the `Profile / Memory / Tools` segmented tabs, a body that alone scrolls, and a fixed footer. Every state change accounts for tool, tokens, and reduced motion:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Sheet opens and closes (`conv-profile`; Cancel `conv-profile-cancel`, close `conv-profile-close`, Escape) | kit `Dialog` (`ModalLayer`, `animation={dialogAnimation()}`, `"fade"`), `bg-black/50` backdrop hidden from screen readers; the backdrop does not dismiss it, so a stray click keeps the edits; Escape and close are refused while a save or archive runs (`dismissible={!command.busy()}`). Focus starts on the close button (so Escape reaches the sheet; Tab moves on to the tabs and Name); the conversation stays mounted under the sheet | `dialogAnimation()` resolves to `"none"`: the sheet appears and leaves at once |
| Tab switch (`conv-profile-tab-profile` / `-memory` / `-tools`) | Full-width `Tabs` (`TabsList class="w-full"`) with the native sliding `bg-background` thumb indicator and `motion.color` (`duration-100 ease-out`); the body swaps via instant `<If>`; Tools opens for every agent (its Connectors apply to all), and a Toolsets or Skills section the agent cannot take says so | `motion-reduce:transition-none` on label color; selection stays explicit via `accessibilityState={{ selected }}` and the semibold label |
| Body scrolling vs. footer (`conv-profile-body`, `conv-profile-footer`) | Only the `Scroll` body moves; the footer (New: `conv-profile-later` note, Cancel, Create Bot; Edit: `conv-profile-archive` "Archive Bot…" (`dangerGhost`), Cancel, Done) and a save error (`conv-profile-error`, `role="alert"`) stay in place on every tab | No animation either way |
| Start from (`conv-profile-start`) and Agent (`conv-profile-model`) pickers | `Select` popup with `motion.popup` + `popupStarting` / `popupEnding` (`duration-150` fade/scale); the Agent list has two muted section headers (`groupClass`): "Uses your existing sign-in" then "Uses your API keys"; each item reads `label · glyph status` from `runtimeStatus.ts`; signed-out, blocked, can't-run and unchecked-by-the-last-read items are disabled (`disabled:opacity-40`), not-installed ones are left out. A preset fills Role and Persona at once | `motion-reduce:transition-none`: the popup opens and closes immediately; status stays explicit in text and glyph |
| Agent check (`conv-profile-check-again`) and notices (`conv-profile-model-status`, `conv-profile-model-signin`, `conv-profile-no-agent`) | `Button loading` while `settings.device` reads; status `Badge` (tone + glyph + label) and guidance swap in via instant `<If>` | Spinner stops under `motion-reduce:`; text and glyph stay |
| Memory read states (`conv-memory`: loading, `conv-memory-error`, ready, `conv-memory-new` for a new Bot) | Instant `<If>` swaps: `Spinner` (`accessibilityState={{ busy: true }}`), `role="alert"` error with Retry, or the grouped sections: `MEMORY.md` `Progress` (`conv-memory-resident`, value in words) with `role="alert"` `conv-memory-over-limit`, Open MEMORY.md (`conv-memory-open`) and Show in Finder / File Explorer (`conv-memory-reveal`) with a `role="alert"` failure line, notes, last / next dream (the slot, or Not scheduled, with its condition) | Spinner stops under `motion-reduce:`; the bar takes its width at once; loading, error and over-limit text appear at once |
| Nightly tidying (`conv-memory-dreaming`, `conv-memory-dreaming-hour`, `conv-memory-dreaming-zone`) | `Switch` track color (`motion.color`) and thumb (`motion.thumb`: `duration-200 ease-in-out`), off for a new Bot; in the Bot's settings the hour `Select` and the zone show under it via instant `<If>` while it is on. The sheet has only the switch: Create Bot turns it on after the Bot exists, at the time the Host gives (`bot.setDreaming`) | `motion-reduce:transition-none`: the thumb jumps to the end state; the popup opens and closes at once |
| Toolsets and Skills checklists (`conv-toolset-<id>`, `conv-skill-<id>`) | `Checkbox` tick wash; a toolset's lifecycle shows as muted text, or as a tinted `Badge` with a glyph only when it needs the user; collision and broken-skill alerts and the skills-unsupported callout swap in via instant `<If>` | `motion-reduce:transition-none`; ticks, glyphs and alerts stay explicit |
| Leaving for Settings (`conv-tools-settings` "Manage MCP", `conv-skills-library`, `conv-memory-dreaming-settings`, `conv-profile-setup-pi`) | `Button variant="link"` (`hover:opacity-80`); the sheet closes without saving, then Settings mode opens on its page (`openSettings`: MCP, Skills, General for dreaming, Agents › Pi for Set up Pi) | Instant |
| Save and archive | `Button loading` on Create Bot / Done; Archive Bot… opens `Dialog role="alertdialog"` (`animation={dialogAnimation()}`) over the sheet, focus on Keep Bot and back to Archive Bot… on close | `dialogAnimation()` resolves to `"none"`; spinner stops under `motion-reduce:` |
| Drag / swipe / throw | None in the Bot sheet | N/A |

---

## 14a. Motion Inventory — Bot Settings Tab (`BotSettingsPane.tsx`, owner 2026-12-07)

Edit Bot opens the Bot's settings as a closable right-panel tab (layout and save rules under the inspector's
**<Bot> settings**, §23). It is a tab, not an overlay: Escape does not close it, so Stop Turn still hears the key.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Open / close the tab | Inspector tab swap (`TabsTrigger` chips, `motion.color`); ✕ shows Threads | Instant swap |
| Sub-tab switch (资料 / 工具 / 记忆 / 文件) | `Tabs` segmented, `motion.color`; the body swaps via `<If>`, pending typing is saved first | Instant swap |
| Save state line | `Text` swap in an `accessibilityLiveRegion="polite"` view; failure in `text-destructive` | Instant; the words carry the state |
| Switches, picker, ticks | `Switch` `motion.thumb`, `Select` `motion.popup`; a refused change flips back to the saved value | `motion-reduce:transition-none` |
| Nightly tidying turned on or off | The hour and the zone show under the switch via instant `<If>`; the controls disable until the save settles | Same |
| Archive Bot… | `ArchiveBotDialog` alertdialog (`ModalLayer`), focus starts on Keep and returns to Archive… | Instant |

## 15. Motion Inventory — Onboarding, Toolsets, Skills, Price Convention & Finance Views

Covers post-Slice-5 screens and panels across `src/features/onboarding/OnboardingScreen.tsx`, `src/features/settings/McpPanel.tsx`, `src/features/conversation/BotToolsPanel.tsx`, `src/features/settings/SkillsSettings.tsx`, `src/features/settings/SkillsPanel.tsx`, `src/features/conversation/BotSkillsPicker.tsx`, `src/features/settings/PriceConventionSetting.tsx`, and the fin-ui catalog that `src/features/conversation/genui/renderer.tsx` registers:

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| First-run onboarding (`OnboardingScreen.tsx`) | See §18 | See §18 |
| Settings › Custom tools page, list and Add dialog (`McpPanel.tsx`, `AddToolDialog.tsx`, `store.ts`) | Opening from `ProfileEditor` (`openMcpSettings`) routes to Settings › Custom tools, which mounts at the top of its own scroll (§16), so nothing scrolls into view; `mcp-reload`, `mcp-add`, `mcp-remove` and `tool-add-submit` use `Button` (`motion.press`, `loading` on `tool-add-submit`); `Spinner` shows during `registry.loading()`; the Add dialog (`Dialog` `motion.popup`, `Input` `motion.color` for Address and Name) hands a sign-in or access token to `ToolConnectionDialog`; `ToolsetRow` `Badge` pills and `mcp-error` (`role="alert"`) swap via instant `<If>`/`<Each>` | The page swap is instant; `motion-reduce:transition-none` disables button, field and dialog transitions; spinner stops while badges and disabled states stay explicit |
| Settings › Skills list, add draft, and remove dialog (`SkillsSettings.tsx`, `SkillsPanel.tsx`) | `skills-reload`, `skills-add`, `skills-add-confirm`, and `skills-remove-confirm` (`Button` `motion.press`) show `loading` during `running` (`"reload"`, `"add"`, or `"remove"`); `Spinner` shows while `library === undefined` and `failure === null`; `skills-add-draft` (`Input` `skills-add-id`), `SkillRow` (`STATUS_BADGE` `verified` ✓ / `missing` ! / `invalid` ✕ `Badge`), `skills-agents` (`Badge`), and `skills-error` (`role="alert"`) mount via instant `<If>`/`<Each>`; `Dialog` (`testID="skills-remove-dialog"`, `role="alertdialog"`, `animation={dialogAnimation()}`) guards dismissal on `props.running !== "remove"` | `dialogAnimation()` resolves to `"none"`; button and input transitions and spinner stop under `motion-reduce:` while status symbols and alerts stay explicit |
| Settings › Tools import banner (`ImportFromAgents.tsx`, #2896) | Shows only when `tools.scan` finds importable tools: one line with the count and up to three names, `settings-tools-import-view` (outline) toggles `settings-tools-import-list` (one `Row` per found tool that is not added: name, "From Claude/Codex · reason", an Import button only when importable), and `settings-tools-import-all` (primary) shows a `Spinner` while importing; the outcome line and `settings-tools-import-error` mount via instant `<If>` | No animation; the spinner stops under `motion-reduce:` |
| Bot Tools & Skills checklists in the Bot sheet (`BotToolsPanel.tsx`, `BotSkillsPicker.tsx`) | See §14 | See §14 |
| Settings › Price Convention (`PriceConventionSetting.tsx`) | `Select` (`testID="settings-price-convention"`) uses `motion.color` on trigger/items and `motion.popup` + `popupStarting` / `popupEnding` (`duration-150` fade/scale) on the popup; disables while `saving()` or while `priceConventionPreference() === undefined && !props.loadFailed`; load/save errors mount in-flow `role="alert"` text | `motion-reduce:transition-none` opens/closes the popup at once; preference updates in place with no added motion |
| Widget cards, finance charts & detail panel (`genui/WidgetCard.tsx`, `renderer.tsx`, `Details.tsx`, `DataView.tsx`, `ReportCard.tsx`) | gen-ui `GenUiItem` draws each widget surface (standard catalog and fin-ui catalog) inside the card's `<Scroll>` body, whose height is fixed per body component (`STANDARD_HEIGHTS` / `FINANCE_HEIGHTS` in `bodyHeight`), so a new rev redraws in place with no height shift or enter animation; the surface remounts only when the language or price convention changes; the notice line (`widget-<key>-notice`, `h-4`, polite live region) swaps its text with no motion, and an accepted action disables the card's Form submit and Confirm buttons; a fin-ui component that throws while drawing shows `DataView` tables in its place (`renderer.tsx` `ErrorBoundary`); `widget-<key>-expand` (`Button` `variant="ghost" size="sm"`) opens the detail panel, in the inspector at 1100 pt and wider, else `WidgetDetailSheet` (`Sheet`), and `ReportCard` opens a report's panel the same way | Surfaces and fallbacks draw statically in both modes; Expand, the panel `Tabs`, and the `Sheet` follow their `src/ui/` reduced-motion behavior |
| Drag / swipe / throw | None in these screens or panels (wide tables/bodies use standard `Scroll` containers only) | N/A |

---

## 16. Shell IA & Motion Inventory — Bot list, conversation, inspector, settings mode (#2696)

Written before the P1 shell (`App.tsx`, `src/features/shell/`, `src/store.ts`, `src/desktop.ts`). One window, one
`store.ts` route:

- **Route** (`store.ts` `route()`): `{ mode: "bots" }` (the default) or `{ mode: "settings", page }` with `page` one of
  `general` · `device` · `agents` · `agents/pi` · `skills` · `mcp` · `updates` · `recovery`; development builds add
  `{ mode: "gallery" }`, reached only from the Debug menu. The selected Bot (`selectedBotId()`), the inspector tab
  (`inspector()`: `threads` · `profile` · `preview` · `document`, or `null` when closed; §23) and the Bot search text are separate store
  signals, so settings and back keep them.
- **Bots mode**: left `BotList` sidebar (`w-60`): New Bot (`+`, `mod+n`: the Bot sheet, §14), Search field (`mod+f`; filters by Bot
  name, role and agent), the Bot rows (name on one line; then at most two lines, ending in an ellipsis, of the Host's preview of the latest row — `You: …`, the reply, Context
  cleared, Turn ended — with its time, or the Bot's role while there is none, #2698 D1; which AI runs a Bot shows only in its settings, owner 2026-12-11; its status glyph and pending-approvals badge, §17), a usage line above the footer (`UsageButton`, P-Usage board: the two fullest AIs with their share, the warning colour from 80% and the words too; it opens a compact popover listing each AI's fullest window, when it resets and its share, each AI leading to AI accounts, and Add another account / Manage accounts at its foot; hidden when no AI reports; `usage.view` is read once the Host runs, hourly and on entering Settings › AI accounts), and a footer row with the live Host status (`HostStatus`: the state's symbol in its tone, then its words in muted text, "Running" alone while no work runs; aligned with the Groups heading) and the Settings gear (`mod+,`). On Windows and
  Linux, which show no global menu bar, a `…` button at the top of the sidebar opens the same application menu, each
  top-level menu (the app's, File, Bot, View, Debug) as a submenu as a menu bar's (`appMenuSections`), so it stays a
  handful of rows at any window height and display scale (150% on 1920×1080 cut a flat list off, win2 run #2516). Centre: the conversation header (sidebar toggle, Bot name, role pill, More menu, inspector toggle; the overview's and a room's header lead with the same toggle, `panel-left` "Hide sidebar" / "Show sidebar", owner 2026-12-11: it folds the whole sidebar away, the page then reaching the window's left edge and keeping clear of the traffic lights; Settings always shows its navigation, and Find Bot brings a folded sidebar back) over the
  transcript, which fills the column, and the composer pinned at the column's bottom, with the Bot sheet (§14) over them. Right: the inspector, closed by default, toggled with `mod+alt+i`;
  `mod+alt+1..3` open its Threads / Library / Preview tab (§23). It closes by itself when the window becomes narrower than
  `1100` pt and can still be opened at any width. At `1100` pt and wider a widget's Expand shows its detail panel in
  a document tab of the inspector (§12, #2702 D11, §23), and a report's Open report its full view the same way (§22);
  `inspector()` then reads `document`. The All entry, threads, the activity pill and thread cards are §23.
- **Settings mode** (plain-app redesign, owner 2026-12-07, after the Claude app's settings): the sidebar becomes the
  settings navigation: Back to Bots, a search field that filters the pages by name and lists the single settings whose name matches under
  their page (`settingsIndex.ts`; choosing one opens its page and scrolls to its row), then icon rows in groups split by
  a hairline (`SETTINGS_NAV`): General · AI accounts | Skills · Connections · What Bots can do |
  Updates | **Advanced**: Device and diagnostics · Custom tools · Use from other apps (only when the
  build serves an MCP server to other apps), and the Host status. Connections holds the connectors and the product
  account. Each page follows its Settings board (§21). AI accounts links to
  `agents/pi` (the API keys screen).
- **Menus** (`desktop.ts`, Shortcuts board, D15; `mod` is Command on macOS and Ctrl elsewhere, `alt` is Option):
  app menu Settings… `mod+,`, Check for Updates…, Restart Host `mod+shift+r`, Quit; File New Bot… `mod+n`, New
  Thread… `mod+t` (§25), Find Bot `mod+f`, Close Window; Bot Edit Bot… `mod+e`, Clear Context `mod+shift+k`, Stop Turn
  `escape`, Archive Bot… (always confirms, no shortcut); View Show/Hide Inspector `mod+alt+i`, the three tab items
  `mod+alt+1..3`, Show All `mod+0`, Back to Main `mod+[`, Previous / Next Thread `mod+shift+[` / `mod+shift+]` (§25), and
  the first nine Bots in the sidebar's filtered order `mod+1..9`; Debug (development builds only). The tray shows the
  status, the pending approvals line while there are any (§17), Open, Settings… and Quit. Stop Turn is disabled while any overlay (`Dialog`, `Sheet`, `DropdownMenu`, `Popover`)
  is open, so Escape first closes the topmost overlay and stops the turn only when none is open.
- **Full-window states**: the Host state screen (§18) takes the whole window while the Host is not running, and
  first-run onboarding (and its pending spinner) takes it once the Host runs; the menus' New Bot… and Find Bot leave
  onboarding for the Bot list, Settings… for Settings. No recovery banner sits above a page: restore and start fresh
  live on the Host state screen (`RecoveryPanel`).

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Bot row hover, press and selection | `Item` `motion.color` (`duration-100 ease-out`) on the selected `bg-sidebar-accent` row; the conversation swaps in only once its own `board.view` read lands | `motion-reduce:transition-none`; selection stays explicit via `accessibilityState={{ selected }}` |
| Bot search filtering | Rows mount and unmount at once (`List` keyed by Bot id); a "no match" line appears in flow | Identical |
| More menu | `DropdownMenu` popup chrome (`motion.popup`, `duration-150` fade/scale); Escape and a press outside close it and focus returns to its trigger | `motion-reduce:transition-none`: opens and closes at once |
| Inspector open / close (button, `mod+alt+i`, auto-collapse under `1100` pt) | Instant conditional mount of the inspector column; the conversation column takes the width back in the same layout pass; no slide | Identical |
| Inspector tab switch | `Tabs` sliding `bg-background` thumb indicator and `TabsTrigger` `motion.color`; the tab body swaps at once | `motion-reduce:transition-none`; selection stays explicit via `accessibilityState={{ selected }}` |
| Bots ↔ Settings mode, settings page selection | Instant swap of sidebar and page (zero hidden trees); the settings nav row uses `Item` `interactiveColor`; the page scroll starts at the top | Identical |
| Archive Bot… confirmation (More menu or Bot menu) | `Dialog role="alertdialog"` with `animation={dialogAnimation()}`; focus starts on Keep and returns to the More button | `dialogAnimation()` resolves to `"none"` |
| Clear Context from the header, More menu or `mod+shift+k` | `Button loading` on the header button while `thread.clear` runs; a failure shows `role="alert"` text under the header | Spinner stops under `motion-reduce:`; error text appears at once |
| Host status (sidebar footer) | `HostStatus` swap: the symbol's tone, symbol and words | Instant; symbol and words always shown |
| Drag / swipe / throw | None in the shell (pane widths are fixed tokens) | N/A |

---

## 17. Motion Inventory — Pending approvals (#2698)

Written before the P3 Bot list, tray and inspector Activity changes (`ShellSidebar.tsx`, `desktop.ts`,
`ActivityScreen.tsx`, `ActivityCardView.tsx`). One number, three places:

- **The number**: `board.view`'s `BotView.pendingApprovals` (#2698 D2), the sum of `summary.pendingApprovals` over the
  `activity.cards` whose `botId` is that Bot. Each Bot row shows its own; the store's `totalPendingApprovals()` sums them
  for the tray and the app-icon badge. Nothing else counts approvals.
- **Bot row**: the second line starts with a status glyph (StatusGlyphs board): `!` in `warning` while the Bot has
  pending approvals or waits for an answer, `▲` in `destructive` when its runtime is unavailable, `◐` / `↻` / `■`
  muted for working, profile updating and archived, none when idle. Only the states that need the reader are coloured.
  Under the time, a `warning` `Badge` with `!` and the count shows while the count is above 0. The row's accessible
  label adds the count in words (`2 approvals pending`), so neither the glyph nor the badge relies on color or shape.
- **Tray**: below the status line, `1 approval needed` / `N approvals needed` while the total is above 0; choosing it
  shows the window and selects the first Bot (in `board.view` order) that has one.
- **Dock / taskbar badge** (ADR-055 D2): the same total on the app icon through `Notifications.setBadge`, set by
  `syncDesktopChrome` in `desktop.ts` next to the tray from the same `totalPendingApprovals()`, and cleared at 0. The
  Dock on macOS (no permission asked), the taskbar button on Windows (up to `99+`; hidden with small taskbar buttons),
  Unity-launcher docks on Linux, nothing elsewhere. A refusal or an unsupported platform is ignored without a message:
  the Bot list and the tray always carry the same number. The app shows no system notifications (ADR-055).
- **No Activity list** (owner 2026-12-06: "activities 已经在 Threads 里有了"): the inspector's Activity tab, with its
  Needs you and Turn cards, is retired. A pending approval is decided on its working row in the transcript (§19) and
  its thread sits in the Threads tab's Needs you group (§23); the renderer reads `activity.card` only for working rows.
  Nothing in the right panel configures anything (owner 2026-12-05, 2026-12-06): the computer's name
  (`BoardView.deviceName`, #2704) heads Settings › Device's This device, the app's status is the sidebar footer's, and
  connectors are Settings › Connectors'.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| A Bot's pending count changes (a request arrives, either entry decides it) | The row's glyph and `Badge` swap in place on the next `board.view` read (each Host state hint, the 1.5 s busy reread); the badge mounts and unmounts at once, without enter animation; the row keeps its height (the badge sits in the trailing column under the time) | Identical; glyph, count and the label's words always shown |
| Tray approvals line appears, changes or leaves | The native tray menu is rebuilt from the same store state as the application menu (`syncDesktopChrome`); the OS draws it | The OS menu follows the system's reduced-motion setting |
| App-icon badge appears, changes or clears | `Notifications.setBadge(total)` only when the total changes, in the same `syncDesktopChrome` pass as the tray; the OS draws the badge (Dock bounce and toasts are never used) | The OS's own drawing; no app animation either way |
| Drag / swipe / throw | None | N/A |

---

## 18. Host State Screen & First Run — Motion Inventory (#2701)

Written before the P6 code (`App.tsx`, `src/features/shell/HostStateScreen.tsx`, `src/features/shell/RecoveryPanel.tsx`,
`src/features/onboarding/OnboardingScreen.tsx`, `nsh-design/src/radio-group.tsx`, `nsh-design/src/badge.tsx` `HostStateMark`). Boards:
HostState, Win-HostState, FirstRun.

- **Host state gate** (`store.ts` `hostGate()`): while the Host is `starting` (or no Host state arrived yet and the
  start did not fail), `restarting`, `stopped` or `failed`, the whole window shows the Host state screen instead of
  the sidebar and page; the route, the selected Bot and the inspector tab stay in the store and come back with the
  app. A failed `ByokShell.start` (no supervisor at all) is not gated: the app shows `Offline` and Settings › Agents ›
  Pi keys offers the retry.
- **Starting / restarting**: the state's mark (`HostStateMark`: glyph on the `host-*` tint), a label, a title and an
  explanation, then an indeterminate `Progress` with "Your Bots and conversations appear as soon as it's ready."; the
  restart countdown is the bar's value text. No action: the app comes back by itself.
- **Stopped / failed**: mark, label, title, what happened ("Nothing was changed or deleted"), the "Your data is safe"
  note, then exactly one primary button and the rest as link buttons, in Tab order: primary → Start over… → Export
  problem report. When the app knows the cause (`HostStateScreen.tsx` `stopCause`: the Host's `storeNotBound` = another
  copy of the app's data holds this computer's sign-in, `device_revoked` in its reason = this computer was removed from
  the account), the body says that cause in plain words instead of the general line. Another copy holding the sign-in
  offers only Start over… (a snapshot of this copy would be refused the same way); its confirmation adds that the other
  copy keeps its files but signs in and pairs again on its next launch (the shell passes `--replace-other-store`). The primary is
  Go back to how it was before the `<date>` update when the Host refused its
  store (its precheck, or the embedded server refusing the device enrollment) and a snapshot of this version exists (the date is when the update kept it, `complete.json` `at`), else Start fresh… on a
  refused store, else Try again (`restartHost()`); a daemon halt offers Try again first and the snapshot as a link.
  A failed Host (restarts exhausted, the Host has exited) offers only Try again. The screen shows no version, Host
  state, reason, code or path (owner 2026-12-08: it is for ordinary people). Those go only into the problem report:
  `settings.exportDiagnostics` writes `<product>-problem-report-<time>.json` (the Host state and reason, then the SDK
  support bundle) into the user's Downloads folder, or the Host's own folder when there is none, and the screen says
  which in words ("The problem report is in your Downloads folder…"), never the path.
- **After a failed update**: the gate unmounts Settings › Updates, so when the update's own recovery left the app not
  running (`updateView().failure` carries a recovery code, or the install damaged the app folder), the screen shows
  that failure under its title in every gated state, as the same `role="alert"` text Settings › Updates shows (§13,
  `UpdateFailureText`, centered): what failed, then "The current version did not start again." or the repair. Its
  copy says "the app" or names it, never Host. Other update refusals (a failed check, an install whose app came back)
  stay off this screen. The screen adds no Updates action: its one primary action already starts the app again. Once
  the app runs again (`hostReady()`: the start succeeded and the Host serves), that failure and its recovery code
  clear in the store (`store.ts` `mirrorHost`), so neither this screen nor Settings › Updates shows them any more; a
  start that fails again keeps them on this screen. A damaged app folder keeps its repair line in Settings › Updates.
- **Download link**: while the app cannot start (the screens labelled "Couldn't start": a store this version cannot
  read, and a Host that failed for good), the screen ends with "Download the latest version", a link to the brand's
  release page (`brand.releasePageUrl`; `ReleasePageLink`, the same one as Settings › Updates, §13), opened through
  `links.ts` only when its origin is in `brand.externalOrigins`; with no allowed page there is no link. It is the last
  Tab stop, after Export problem report. Starting, restarting and a daemon halt (Try again is its answer) show no link.
- **Gallery preview** (#2704): the screen takes the Host state it shows (`host`) and what its recovery presses call
  (`RecoveryCalls`) as props. The app passes the live state and `LIVE_RECOVERY`; the dev Gallery's "Host State Screen"
  card shows it for the Gallery's preview state (Starting, Restarting, Stopped, Store refused, Failed) with stand-in
  calls, so its buttons show a notice and never restart, restore or move anything.
- **First run**: "Choose where your Bots run", one `RadioGroup` of the installed agents (not-installed and unreported
  ones are left out and named in the footer), each row with its status glyph + label; signed-out, blocked,
  timed-out and can't-run rows are disabled with their reason as the row's second line; Pi with your own key is the
  last row. Check again sits under the list; the primary button names the choice ("Continue with Claude Code",
  "Continue with Pi").

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| App ↔ Host state screen (gate opens or closes) | Instant swap of the whole window, zero hidden trees; the screen's text column is a polite live region, so the new state is announced | Identical |
| Starting ↔ restarting ↔ stopped / failed on the screen | Mark glyph, tint, label, title and body swap in place; the progress block and the recovery block mount by instant `<If>` | Identical; glyph and label always shown |
| An update failure behind the gate appears or clears | Instant `<If>` mount of `UpdateFailureText` (`role="alert"`, so it is announced) under the text column; it clears with the next update step, or once the app runs again (the gate then unmounts the screen, and Settings › Updates no longer shows it either) | Identical |
| Indeterminate progress (starting, restarting) | `Progress` (no `value`): `w-1/3` indicator `animate-pulse`; restart countdown in its value text | `motion-reduce:animate-none`: the bar stays still, value text keeps the state |
| Snapshot read while stopped | `Spinner` (label "Checking for a snapshot…") until `shell.state` answers, then the actions mount at once, so the primary never changes under the pointer | Spinner stops; label kept |
| Primary button, Start over…, Export problem report, Try again | `Button` `primary` / `link` (`motion.press`, `interactiveColor`); `loading` while restart or export runs; all disable on `recoveryBusy` / quitting | `motion-reduce:transition-none motion-reduce:active:scale-100`; busy and disabled states stay explicit |
| Go back / Start over confirmation | `Dialog role="alertdialog"` `animation={dialogAnimation()}`; focus starts on Cancel and returns to the action that opened it | `dialogAnimation()` resolves to `"none"` |
| Export result or refusal | Where-it-went line (`accessibilityLiveRegion="polite"`) or `role="alert"` text mounts under the links | Identical |
| Download link (refused store, failed Host) | `ReleasePageLink` (`host-state-download`): `LinkText` (`hover:opacity-80`, `cursor-pointer`, `FOCUS_RING_CLASS`), centered under the recovery block; instant `<If>` mount with the state, none without an allowed `brand.releasePageUrl` | The hover change is instant |
| First-run radio selection (click, Space, arrow keys) | `RadioGroupItem` on `nsh/base` `Radio` in a `RadioGroup` card: `motion.color` hover wash; the dot swaps at once; the primary button's label follows the choice | `motion-reduce:transition-none`; checked state explicit via the radio role |
| First-run Check again, device read, Continue | `Button` `loading` (Check again while the sign-in probe runs, Continue while `bot.save` runs); `Spinner` while the first `settings.device` read runs; errors mount as `role="alert"` text | Spinner stops; busy, disabled and alert states stay explicit |
| Drag / swipe / throw | None | N/A |

---

## 19. Motion Inventory — Conversation pane: bubbles, work card, inline approval, Send / Stop (#2697)

Written before the P2 conversation pane (`src/features/conversation/{Transcript,Composer,WorkCard,ApprovalCard}.tsx`,
`src/features/activity/decision.ts`). Only a state that waits on the user takes a color (`warning` for an approval, the
filled `primary` Send); every other state is grey text (`text-muted-foreground`) with its glyph.

- **Rows**: the user's message is a `Bubble` (`bubble-user`, composer radius) at the trailing edge; a reply is a plain
  `MarkdownView` on the canvas, with no surface; the last clear is a separator line with "Context cleared · <date, time>"
  (`Intl.DateTimeFormat`, the app's language; earlier clears show no line); an ended Turn is one quiet grey line, its glyph first (`✕` failed,
  `○` otherwise). When a setting stopped it, the reason and an `outline` `sm` button to that setting follow; a working row that waits for the setting has the same reason and button (#3557).
- **Message menu** (owner 2026-12-08, `MessageMenu.tsx`): a right click (Ctrl-click, Shift+F10, the Menu key, a held
  finger) on the owner's bubble or a reply opens a `ContextMenu`: 回复 (quotes the message in a chip above this
  thread's composer, `conv-composer-reply`, with ✕; the send carries it as Markdown `>` lines, cut at 400 characters,
  then the typed text), 复制 (plain text: a reply's Markdown marks go), 复制为 Markdown (replies only), a line, and
  删除消息 in `destructive`. Copy says 已复制 or how to copy by hand in one polite line (`conv-copy-notice`); the app's
  one clipboard write stays `copyText` (ADR-055 D3). Delete asks once (`conv-delete-dialog`) and hides the message
  from this app's view of the thread (kept in app storage, `messageActions.ts`): the Bot has read it and keeps it, and
  the dialog says so. The owner's bubble text is not selectable, because a selection takes the right click.
- **Work card** (the `working` item): what keeps the Turn from starting ("Waiting: reason", or "This work has reached its
  limit" once its budget is used up), else "Working on it · <elapsed>" from the item's `startedAt` (a store clock that ticks
  once a second while a card shows; `Intl.NumberFormat` units) and, at the trailing end in `text-xs` muted, "Turn N":
  `activity.card(taskId).turnOrdinal`, the Turn's absolute 1-based position in its thread from K8 (#2847); then the latest steps of `activity.card(taskId)`'s
  timeline as short phrases ("Ran a command", "Edited a file"; consecutive equal steps fold into one line with `×N`),
  and a "Waiting for you to approve" line in `warning` while approvals wait. No commands, paths or ids (owner 2026-12-11,
  「用 UI 说话」). `taskId` is read from the latest view each time; it changes when K8 runs the Turn again.
- **Approval card** (each `working.approvals[]` entry): a question title, the request's own summary (what it approves,
  three lines at most), and "Don’t …" (reject) before the approve action. No explanatory sentence, scope or undo line and
  no technical details (owner 2026-12-11, 「用 UI 说话」). A `warning` 1 px outline marks it (`Card tone="warningOutline"`).
  The decision runs through the same store state and `activity.approve` / `activity.reject` call as the inspector's
  Activity card (`decision.ts`), without the inspector's extra OS alert: the card is the question.
- **Composer** (owner 2026-12-07, boards P-Chat / P-ComposerPlus / P-ComposerSlash / P-ComposerAt): a wide surface
  (`rounded-3xl`, `card` fill, faint border and shadow, no focus ring: the caret shows the focus) holding the field
  (placeholder "Reply to <Bot>…") and one row under it: a ghost `+` at the left (upload a file or add a folder to the
  Bot's files, open the Bot's Tools tab, pick one of its skills), the model chip at the right
  ("Auto", or the picked model and its 思考深度; its popover lists Auto and only the models of the AI the Bot's main runs
  on, ADR-064 D6, then the efforts that model's runtime lists), and a 32 pt rounded-square button: Send (`primary` once
  there is text or a skill, `secondary` while empty, `↑`) while no Turn runs and Stop (`■`) while one does. `/` (or a Chinese input
  method's `、` / `／`) at the start of a word lists the Bot's own skills and `@` (or `＠`) its other open threads, in one
  list over the field with ↑ ↓ / Return hints. A chosen thread or skill shows as a pill inside the field, above the text
  (owner 2026-12-08: a pill is a chosen option, like an activated skill), with ✕ to drop it; Backspace in an empty field
  drops the last one. The message goes to the chosen thread, and a chosen skill leads it as `/<skill name>` (a skill alone
  can be sent).
  Return sends (also while a Turn runs: the message queues), Shift-Return adds a line; the keys are the field's
  accessibility hint, not a line under it. Stop and Escape both cancel
  the oldest open Turn through the store's `stopSelectedTurn`; Escape first closes the topmost overlay (§16).
- **Next messages** (owner 2026-12-28): the 2 or 3 messages the last reply suggests are listed right under it, over the
  message box, one `outline` `sm` button each, as wide as its words and wrapping, with a muted `↑` after them because a
  press sends the message as it stands. The draft in the box stays. The list shows only while nothing runs and nothing
  but that reply's own figures, report or brief follows it; a failed send keeps it, with the error under the box.
  Settings › "Suggest my next message" turns it off.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| New rows, a working row turning into an ended row or a reply | `List` keyed by the Host's item keys (§9); rows insert without enter animation; a row whose kind changes under the same key mounts its new renderer at once | Identical |
| Elapsed time on the work card | Text replaced once a second by a store clock that runs only while a work card is mounted; `tabular-nums` keeps the width steady; not a live region, so screen readers are not interrupted | Identical (no animation; the text changes once a second) |
| Step lines appearing or changing state (`◐` running → `✓` done / `✕` failed) | Instant text and glyph swap as `activity.card` reloads (with each `board.view` read, Host hint and decision); glyph plus phrase, never color alone | Identical |
| Approval card appears | Instant mount with its `warning` outline; the reject button takes the keyboard focus once per approval (not while the message field has it, so typing is never redirected), and a held Return can only reject | Identical |
| Approve / reject running, refused, or decided | Both buttons disabled and the pressed one shows `Button loading`; a refusal shows `role="alert"` text in the card; the view and the cards reload, and a decided approval leaves the transcript at once | Spinner stops under `motion-reduce:`; states stay explicit in text |
| Send ⇄ Stop | Instant swap of the round `Button` (`size="icon"`)'s glyph, fill and label in place (one button, so keyboard focus stays on it); `motion.press` on press; `loading` while a send or stop runs | Press scale and spinner off under `motion-reduce:`; label and glyph change at once |
| Next messages arrive or leave | Mount with the reply that carries them and unmount once a message is sent, at once: they are part of the reply, and moving them would shift the transcript; the focus goes to the message box | Identical |
| Composer hint line | Text swap (adds "Esc stops the turn" while a Turn runs) | Identical |
| Drag / swipe / throw | None in the conversation pane | N/A |

## 20. Windows Platform Pass — chrome, shortcuts & motion inventory (#2703)

Boards Win-Main, Win-BotDialog, Win-Settings and Win-HostState; the Bot names, dates and counts on them are sample
data. **The Fluent set is retired (owner 2026-12-05)**: Windows draws the same shadcn/ui kit and tokens as macOS
and Linux (§2, `src/ui/README.md`). What stays platform-specific is the window chrome, the menus and keycaps
(`src/desktop.ts`) and the CJK text font (§4).

- **Window chrome: unified title bar (macOS and Windows; #2704 Owner decision 4, owner 2026-12-05)**: the title bar is
  hidden (`src/desktop.ts` `mainWindowChrome`: `titleBar: { style: "hidden", height: 52 }` on macOS, `{ style:
  "hidden" }` on Windows; `installDesktopShell` sets it with the backdrop before the first window opens). Over the
  shell there is no separate title row: the top row of each column (sidebar, page header, inspector header) is a
  `TitleBarRow` (`src/components/window-title-bar.tsx`, through `src/features/shell/ColumnHeader.tsx`), so the column
  tops together are the window's title bar, as in a unified toolbar. On macOS the traffic lights sit inline in the
  sidebar's 52 pt top row (centred in it); on Windows NSH's caption buttons sit at the top right of the rightmost
  column, with no Win32 menu bar. Each row keeps clear of the window controls (`titleBar()`) at the window edges its
  column reaches, which the shell's layout decides (`columnEdges`: the sidebar the left, the inspector the right, the
  page the right while no inspector shows); it never measures where it is, as NSH's `TitleBar` does, whose inset went
  stale on the fixed-width inspector after a maximize or a restore (#2811). `ColumnHeader` puts the row's own padding
  on a view inside it, so that padding never overrides the bar's. Dragging any column top moves the window, a double
  click does what the system's title bar does, a right click opens the window menu (Windows). A whole-window screen (Host state, onboarding) keeps one title
  row of its own (`src/components/window-title-bar.tsx` `WindowTitleBar`, the window title in `text-xs text-muted-foreground`, hidden
  from screen readers, which hear the system's window title). `installDesktopShell` keeps `backdrop: windowBackdrop()`
  (`"window"`, Mica, `DWMSBT_MAINWINDOW`, on Windows 11 22H2+). **Mica shows through (#2736, owner 2026-12-06)**: where
  `drawsWindowBackdrop()` holds (Windows), the app root is a translucent `bg-background/50` canvas over the material and
  the sidebar draws no `bg-sidebar` of its own, so the title row, the sidebar, the page and the inspector all sit on
  tinted Mica, parted by their borders; cards, popovers, dialogs and controls stay opaque. The inspector and the
  whole-window title row never paint a fill on any platform (the root's canvas is theirs). NSH keeps a window opaque
  where Windows draws no backdrop (before 11 22H2, longbridge/nsh#4483), so the app reads no OS version.
  `src/ui/theme.test.tsx` gates text (4.5:1) and status marks (3:1) on the canvas over Mica's flat base tint (light
  `#f3f3f3`, dark `#202020`), which is its luminance whatever the wallpaper and all of it while the window is inactive. No new `nsh.json` capability: the main window's attributes are not gated (`nsh-core`
  `access.rs` `deny_window_attributes` gates only `level` and `pointerEvents`). Linux keeps the system title bar.
- **Menus and shortcuts (Windows)**: one table in `desktop.ts` (`KEYCAPS`, read by `shortcutLabel`) and one menu
  builder (`buildApplicationDropdownMenuItems`) map the Shortcuts board: `mod` is Ctrl, `alt` is Alt, labels read
  `Ctrl+Shift+K`, `Ctrl+Alt+I`, `Ctrl+,`, `Ctrl+Q`, `Enter` (macOS `⇧⌘K`, `⌥⌘I`, `⌘,`, `Return`). Close Window is
  the platform role (`Ctrl+W`); Quit is the app's own item with `Ctrl+Q` (the role would be `Alt+F4`); About, Hide and
  Zoom are macOS only. The app still sets the application menu on Windows, but NSH `2964346` attaches no Win32 menu
  bar to a window whose caption is the app's, so nothing duplicates the sidebar's `…` button (§16); NSH keeps
  matching every item's shortcut against that menu, Ctrl+Q and Ctrl+W included (evidence:
  `docs/researches/2026-12-04-nsh-windows-menu-bar.md`). The `…` menu lists every item of the application menu, in
  order, with the same shortcut labels, and leaves out only the platform's role items, each reachable without it: the
  edit roles (Undo, Redo, Cut, Copy, Paste, Select All) are the focused field's own keys and context menu, Minimize
  and Close Window are the caption buttons (and `Ctrl+W`). `Shell.test.tsx` compares the two lists. Alt alone and
  F10 no longer open a menu bar: the `…` button, reached with Tab, is the keyboard path to the menus. A title-bar `…`
  button or search (Win-Main) stays with D16.
- **Search (D16 interim)**: the Bot search stays at the top of the sidebar on every platform; no title-bar search.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Keyboard focus moving | `focusRing` appears at once (`focus-visible:`), no transition, on both platforms | Identical |
| Window backdrop | Mica stays set but the opaque app root and title row cover it; nothing animates in the app | N/A |
| Title bar (column tops; title row on whole-window screens) | Static (`none`): the title text swaps at once with the route; the window controls' hover and press are NSH's own; the traffic lights' move in and out of full screen is NSH's animation | Identical |
| Column resize | The drag moves the columns in NSH's core frame by frame; the handle's 2 pt indicator shows `bg-ring` while hovered or dragged | Identical |
| Drag / swipe / throw | None | N/A |

---

## 21. Settings Pages & Motion Inventory (#2700)

Written before the P5 settings pages (`src/features/settings/*`, `src/features/keys/KeysScreen.tsx`,
`src/features/shell/LoginItemControl.tsx`). It replaces the Settings rows of §10, §13 and §15 for layout; their
command rules (reads on entry and on an explicit press only, Save waits for a read and the other way round, every
updater call on a press) stay. Every page composes the same pieces from `SettingsLayout.tsx`: the page's serif title
(`SettingsTitle`) at the top of its column, a `PageIntro` line holding only a short state ("Not running") and the page's
actions, sections in the settings look (`settingsLook`, owner 2026-12-07: no boxes; a section is its title, then rows
divided by hairlines with a hairline under the last, each row an icon or name, an optional short `status` and its control
on the trailing side), and `Alert` for every callout and "needs attention" item.
**「用 UI 说话」 (owner 2026-12-11, hard rule):** a control is icon + name + state. No description or help sentence under a
row, section or dialog title, no page intro sentence, no disclaimers, no "On: … / Off: …" explanations (a switch on means
the Bot does it by itself, off means the owner does it), no confirmation layer the owner did not ask for, and no facts a
person does not act on (ids, paths, versions, revisions, hashes, clock skew, raw error codes): there is no Technical details
disclosure. If a control needs a sentence to be understood, redesign it. Check a page's shots with every text covered.
Copy never says Host, daemon, OAR, BYOK, precheck, verdict or sha256; the app's name comes from `brand.productName` (`%{product}`).

- **Page column** (settings review 2026-12-10): every page starts on the same left edge, 64 pt right of the
  navigation, so switching pages never moves the content sideways; `pageWidth()` caps a column of rows at
  `max-w-3xl` and a card grid at `max-w-6xl`. The title bar above the page is empty (window drag only). No boxed
  frames inside a page.

- **Status glyphs** (StatusGlyphs board, `runtimeStatus.ts`): ✓ signed in, ▲ signed out, ? not checked, ◐ check timed
  out, ! untested version, ⊘ version blocked, ■ not installed, ✕ can't run, ▲ rejected during a turn. Only the statuses
  that wait on the user take a tint (`warning`: signed out, untested version; `danger`: version blocked, can't run,
  rejected); the others use the `quiet` `Badge` (no fill, secondary text). Grok's "Sign-in held" is not shown until the
  Host projects it (#2694 D5).
- **General**: Appearance (Language `Select`, Theme `Tabs`, market colors `Select`, #2694 D14) · Startup and sleep (open at
  login `Switch`; keep the computer awake while Bots work, a `Switch`, on by default) · Tidy memory overnight (which AI, for all Bots, saved as it changes; the switch and the time are in each Bot's settings, §14a). No section carries help text
  or a Refresh.
- **Device**: two columns that wrap to one under the minimum width: Needs attention (first, only when an agent's status
  waits on the user or a health check fails; each item links to Settings › Agents with that agent selected) · This
  device (status, tasks running) · Agents on this device (glyph + name, Manage link) · Health checks
  ("N of M checks passed", then each check that did not pass) · Diagnostics (export). Start over lives on the startup
  screen only. Check again re-reads the device.
- **AI accounts** (settings review 2026-12-10): one row per AI: avatar, name with its plan `Badge` ("Max"), the line
  of what the person can do now and, of several models, how many are on, its quota (one compact line per window: its name in the app's language, an `sm`
  `Progress` in the warning tone from 80%, when it resets; "5-hour limit", "Weekly limit" from `durationMs`, else the
  known Claude Code ids, the AI's own label only when the length is unknown; nothing for an AI whose quota was not read),
  then one button only where it is needed (Sign in, or Check again for an AI the app cannot run), a ⋯ menu and, for an
  AI that can work, its on/off `Switch`. The ⋯ menu makes an AI the default that every Bot without a pick of its own talks with; it then
  shows a "Default" `Badge`. With none, each Bot talks with its own AI, and turning the default off goes back to that. The ⋯ menu also has Switch account, Check again (`checkAuth` read
  plus `usage.refresh`) and, for an AI of one model, best for hard or quick tasks and Write a note…; an AI of several
  models opens (chevron) to one row per model with its own switch and menu. Turning an AI on again brings back the models
  that were on. A status `Badge` shows only when it is not signed in. AIs that are not on this computer fold under one
  last row, "n not installed", each with Install, which opens the maker's install page (`agentInstall.ts`); there is no
  field for a command or a path (owner 2027-01-01, after Zoes' Agents page). Then Add other models with an API key (opens
  `agents/pi`), the plan section when the build has a meter (below), and How work is handed out (`Tabs`: Automatic drops
  every rank, so K8 keeps its own order and the Bot picks by task and quota, ADR-064 D4; I'll order them ranks the AIs
  that are on 1..n, with ↑ ↓ per row). Each AI shows in one list only.
- **Copy** (`CopyButton`, the app's only clipboard write; it never reads the clipboard): an `outline` `sm` `Button`
  labelled "Copy", whose accessible label names what it copies ("Copy sign-in command"). The command stays selectable
  next to it. NSH reports a write as `written`, `failed` or `requested` (the platform does not say: Linux) and never
  reads back, so the button says "✓ Copied" for 2 s only after `written`; `failed` or a refusal shows "Couldn’t copy"
  under the button as `role="alert"` text until the next press; `requested` leaves
  the button as it was. No Toast: the confirmation stays next to the control that caused it.
- **Pi API keys**: breadcrumb Agents › Pi › API keys with Reload and Add key; the providers list on the left, the
  provider form on the right; the secret rules of ADR-052 D2 option A are unchanged.
- **Plugins** (first section of Tools library, #3400): one row per installed plugin: tile, name, a warning state line only
  while something is missing (Needs sign-in, Needs a key, Partly unavailable), and one `Switch` for every Bot. What is
  missing is done in the row, one server at a time: Sign in, or a key field with Save, or Try again for a server that
  could not be reached. A chevron opens the row to its skills and tools (a server's name until a task has listed its
  tools) and Remove, which asks nothing more. Add picks a folder; the same plugin picked again is updated. A plugin's
  skills and tools show only here, not again under Added or Custom tools. In the Bot's settings the Tools section starts
  with the plugins that are on, one `Switch` each for the whole plugin (`BotPluginsPanel.tsx`); the New Bot sheet leaves
  them out, since a new Bot gets every plugin that is on.
- **Skills** (Tools library): the catalog (a filled search field and category chips, no status filter; flat rows, two
  side by side when each gets `320` pt, else one: a neutral category tile, title, one line of description, publisher and
  its one action, with the hairline under the text; Add is a ghost `+`, always visible, and an install keeps its words
  because it downloads), then Added (Reload and Add folder… beside its title, then each skill with its name, who uses
  it, status, Remove), then one quiet line naming only the AIs that can't
  use Bot skills yet (none when every AI can). Statuses: Found / Verified quiet `✓`; Folder missing danger `▲`; Can't be used
  danger `✕` (a broken skill blocks the Bots that use it, so it is coloured). There is no Locate action: the library has
  no call to repoint a folder, so a missing folder is removed and added again.
- **MCP**: master/detail. Toolsets list with status, then the selected toolset's preapproved tools,
  availability to Bots, users, Edit and Remove (no servers, commands or revisions). Add and Edit
  replace the detail pane with the editor. Statuses: Ready quiet `●`; Not checked yet quiet `?`; Starting quiet `◐`;
  Needs sign-in warning `▲`; Partly working warning `!`; Stopped working danger `✕`; Can't run here danger `⊘`.
  "Tools found" lists what the servers answered to `tools/list` the last time a task used the toolset (one server: its
  tools; more: each server's tools under its name), with how many and when (`observedTools`, #2704). It says what the
  servers listed, not whether the toolset is ready, so it never changes the status. Before a task uses the toolset, and
  after its definition changes, it says the list appears once a task uses it.
- **Connectors** (ADR-059 D14, owner 2026-12-05): a service is connected once for the device here, never per Bot. The connectors stand one under the other with no list
  beside a detail pane (settings review 2026-12-10): each is one flat row (mark, name, state line, status badge, the one
  action that fits now) with what it needs indented below. Cloudflare's row is titled "Cloudflare price alerts"; once
  connected, Check the connection, Change the alert key and Disconnect sit in its ⋯ menu, and Disconnect asks once more
  inline (with Open Workers). Below the row: Data keys, Cloudflare usage and
  Events and watches: every Bot's watches, each naming its Bot, with Pause/Resume and a two-step Remove. The page reads
  `watch.view` on entry and on each Host state hint only. The per-Bot switch lives in the Bot's settings (§14a):
  its Tools section's Connectors (`BotConnectorsPanel.tsx`, first section) reads `bot.connectors` when Tools opens and
  shows each connector as one `Switch` with a line on what On and Off mean. A flip sends `bot.setConnector` at once and
  shows the Host's answer; a refusal puts the switch back and says why (the New Bot sheet sends it after `bot.save`, so
  the Bot exists first). A connector that is not connected shows "Not connected" and "Connect in Settings" instead of
  a switch, and a switch that is off over existing watches says
  they keep reporting until paused or removed here.
- **Product account and Use from other apps** (ADR-065 D2, #2692): the account is a flat row on Connections, like
  Cloudflare's, when the build has one (connected: account and since when in its state line, Check again and Sign out in
  its ⋯ menu); the MCP server other apps use is Advanced › Use from other apps, listed only when the build has it
  (`connect.view` is read while Settings shows, and on each Host state hint; a read that fails shows its error and Retry
  on Connections). The account card follows the adapter's
  state: Sign in; while authorizing, the code (large, selectable, Copy), the https link the Host checked (selectable,
  Copy, Open in browser) and the same link as a `QrCode` (kit, black on white in both themes) for a phone, with when the
  code expires and Cancel (owner 2026-12-07: device approval, never a stored token); connected shows the account, the
  relay `Badge`, Check again and Sign out (asks first); "sign in again" for `reauth_required`. Apps on this computer
  (MCP): the enable `Switch`, the HTTP address and the stdio command (selectable, Copy; the key goes in the env var named
  there, never in the command) and Test. Keys: one row per key with its scopes, created and last used, Revoke (asks
  first; revoked keys stay listed, muted). New key is a `Dialog` (name, scope checkboxes with the provider's defaults
  ticked); the key shows once in it, selectable with Copy, until Done. Recent calls: metadata only (tool or method, key,
  HTTP or command, time, duration, outcome `Badge`), 20 a page with Show older.
- **Plan** (ADR-065 D3, on AI accounts): the product's plan when the build has a meter (rows as `Progress` with "used
  of limit", pending and reset; uncapped rows as a value), Manage plan opens the https billing page in the browser.
  There is no separate Usage page: each AI's quota sits in its own row on AI accounts.
- **What Bots can do** (`abilities`; settings review 2026-12-10: Browser and computer and Permissions as one page;
  ADR-065 D4, #2856, ADR-058 D7): an intro that the rules hold for every Bot, from the app or a paired website. Going
  online, then Using your computer: each its switch row (§26), then, while on, one row per kind of action (Only looks,
  Changes things, Risky) naming its tools, with an Allow / Ask me each time / Don't allow segmented choice for the whole
  group (Mixed selects nothing) and Set one by one opening each tool's `Select` (Default: … when changed). The Host
  stores one decision per tool, so a group's choice sends `permissions.setToolDecision` for each tool that differs, each
  on the revision the last write returned; picking a tool's default clears its override; a conflict rereads. Working on
  their own (`RunWithoutAsking.tsx`, #3557) is one switch, Let Bots work without asking: on opens an `alertdialog` that says what
  on and off mean, which AIs take no task while it is off (`onlyWithoutAsking` models of this build), that the choices for single tools stay, and that Pi does not follow it yet, with the focus on Cancel; off is one step. Each product toolset follows under its name (lock `Badge`, which Bots get it, its own tools' groups). The page ends with
  Always: the fixed rules as three plain sentences (each Bot's own tools and folder; a confirmation card before acting
  outside; its own routines and memory).
- **Updates**: a one-line intro, then one group: a row with this version, its update status and the action that fits
  (Check for updates, Download, Restart and update), and the Update automatically switch. Then "If an update goes
  wrong": Go back to the previous version, with the copy saved before the last update (its version and date) or that
  one is saved before the next. Settings is only reachable while the app runs, and going back acts only while it cannot
  start, on the Host state screen (§18), so this section has no action.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Page entry and page switch | Instant mount at the top of the page scroll (§16); sections and rows have no enter animation | Identical |
| A setting chosen in the settings search | Its page mounts as above, then `reveal({ vertical: "center" })` scrolls the page to its row, also when the row shows only after a read | Jumps there without scrolling |
| Model rows of an AI, "n not installed" | Open and close at once under their row | Identical |
| Reads and Check again / Refresh / Reload | `Button loading` on the pressed action; content swaps in at once when the read lands; failures are `role="alert"` text in flow | Spinner stops under `motion-reduce:`; content and errors appear at once |
| Master/detail selection (Agents, MCP, Pi API keys) | `Item` `motion.color` (`duration-100 ease-out`) on the selected `bg-sidebar-accent` row; the detail pane swaps at once; the selection lives in `store.ts` | `motion-reduce:transition-none`; selection stays explicit via `accessibilityState={{ selected }}` |
| Status changes (agents, health checks, skills, toolsets) | `Badge` swap: glyph + label, tint only for `warning` / `danger` | Instant swap; symbol and label always shown |
| Copy pressed (Settings › Agents login command) | `Button` `outline` `sm` press (`motion.press`, `duration-150`, scale `0.97`); on `written` the label swaps in place to `✓ Copied` (same width class, no layout shift) inside a polite live region and swaps back after 2 s; a failure adds `role="alert"` text below without animation | `motion-reduce:` press scale `1.0`; label swap and alert text identical (no animation either way) |
| Switches, segmented theme control, selects, checkboxes | Their `src/ui` motion (`switchThumb`, `Tabs` sliding thumb, `popupTransition`, checkbox wash) | Each control's own reduced-motion rule |
| Confirmations (Remove skill, Restart and update) | `Dialog role="alertdialog"` with `animation={dialogAnimation()}`; focus starts on the safe button and returns to the opener | `dialogAnimation()` resolves to `"none"` |
| Let Bots work without asking: the yes, a failed save | The same `Dialog`; `Button loading` on Turn on; the switch thumb moves only once the Host saved it; a failure is `role="alert"` text in the dialog or under the row | `dialogAnimation()` resolves to `"none"`; the thumb swaps at once |
| Drag / swipe / throw | None on these pages (which AI tidies is set by choosing, not dragging) | N/A |

---

## 22. Motion Inventory — Dynamic report chip and full view (#2704, ADR-056 D8, ADR-0090)

Written before the report renderer (now gen-ui NSH in `src/features/conversation/genui/`) and `src/components/ai-narrative.tsx`. A report is one transcript row
(`kind: 'report'`, key `r<n>`) that carries only its summary envelope; the full view reads the surface with `thread.report`. The
widget cards that the report cites fold into it and show only there and in the Library (ADR-0090, §43; this replaced
ADR-056 O5). Every state change accounts for tool, tokens, and reduced motion.

- **Report chip** (`ReportChip`, `AnswerChip`; ADR-0090 replaced the summary card): one row of fixed height (`h-14`,
  `max-w-xl`, `rounded-lg`, `border`, `bg-card`) after the Bot's reply, drawn from the envelope alone: a `file-text`
  glyph on `bg-muted`, the title (the report's conclusion, semibold, truncated), one facts line in `muted-foreground`
  (the kind, Report or Dashboard; the subject codes; `N blocks`; `N not loaded` while a block is not ready; the
  report-level `Data as of`; "In Google Drive" once saved there, §39), and a `chevron-right`. The whole row is the button
  ("Open report {title}"); it opens the full view. No narrative, no chart, no counts in symbols. Its id and rev show
  nowhere. A report of a Turn that still runs shows no chip yet: the Turn's working row counts its blocks (§43).
- **No envelope on the chip** (ADR-056 D5): a report that the Host placed with `envelope: null` keeps the same row and
  height; the title falls back to "Report", the facts line says "This report can’t be shown.", the row is dimmed and
  does not open, so its payload is never read.
- **Full view**: the widget detail route (§12, #2702 D11) with `store.ts` `WidgetDetail.itemKey` = `r<n>`: the inspector
  column at a window at least `1100` pt wide, a right `Sheet` when narrower, and the focus back on the chip
  (`RestoreFocus`) after Close, Escape, a backdrop press, or closing the inspector (`mod+alt+i`, Hide Inspector) while
  the focus was inside; an inspector tab switch (`mod+alt+1..3`) while the focus was inside gives it to the newly
  selected tab (§12). Content (owner 2026-12-11: the header must not waste space): one header row with the title, its subtitle and
  report-level `Data as of` on one muted line under it, and at the row's end the tab's actions as `ghost` `icon-sm`
  buttons with tooltips (Report: Print, printer; Data: Export CSV, download; then Google Drive, §39) and, in the
  inspector, Close; then the **Report** / **Data** tabs and the content. No kind label row, no action row and no
  Technical details. A block's line under it is only its own `Data as of`, never a tool or server name. The payload is read with
  `thread.report` and kept in `store.ts` by `(botId, itemKey, rev)`; a new rev reads it again. An unknown payload
  `schemaVersion` or node type shows the view's `upgrade_required` body in place of both tabs' content; the header stays.
- **Node mapping** (only `src/ui`): `report_root` is the header and a vertical stack (`gap-4`); `section` is its heading
  (`role="header"`), its description in `muted-foreground`, and `Separator tone="subtle"` between sections; `grid` lays
  its children in `columns` columns while its measured width holds two of `240` pt, else one (the inspector at its first `360` pt
  and the `Sheet`'s `w-80` are always one); `tabs` / `tab_panel` are `ui/Tabs` with the widget `tabs` look and keys, the
  selected panel kept in the store with the detail (it survives the move between inspector and `Sheet`); `narrative`
  and `callout` are `AiNarrative`; `data_block` is the block's title, its body drawn by the gen-ui catalog renderer
  (`genui/renderer.tsx`, the same one a widget card uses) with no Expand footer, as tall as its content (the view scrolls, so a block never
  clips; only a chat card keeps the fixed body height of ADR-053 D2), `"compact"` with `layout: "compact"`, and, under
  it, the block's source and its own `Data as of`.
- **`AiNarrative`** (`src/ui`): `bg-ai-narrative` with a `border-l-2 border-ai-narrative-rule` rule and no radius (a
  quote, not a card). It always starts with the label "AI interpretation" (`AI 解读` / `AI 解讀`) in
  `text-ai-narrative-foreground` after a `✦` in `text-ai-narrative-rule`; that row is for the eye, and a screen reader
  hears the same label as the name of the view's `role="group"`. A callout adds its
  tone symbol (`info` ⓘ, `caution` ▲ in `text-warning`, `neutral` none) and title. The body is `MarkdownView` with
  `html: false, images: false, links: false` (ADR-053 D8 `text`), and the cited blocks' titles are listed under it in
  `muted-foreground`. It is never `Alert`: a notice's tint means the app's own state.
- **Block states** (ADR-056 D8 invariant 4): `failed`, `unavailable` and a block body that throws while drawing are a
  `Card tone="muted"` with symbol and text in `muted-foreground` (`✕` failed or not drawn, `○` unavailable), never
  `destructive`. **Retry** shows only when L1's `canRetryReportBlock` allows it; the default block registry never
  writes a block that is not ready, so the public build shows none (ADR-056 D4). An unknown block kind is that block's
  own `upgrade_required` surface; the rest of the report is drawn.
- **Missing values** (ADR-056 O7): a missing number shows as nothing, in reports and in widget cards, and its
  `accessibilityLabel` reads "No value"; stale data shows as usual, with its date. A value that has a label of its own
  shows label first, in one format whether it is blank or not: a `metric_compare` tile's earlier value is
  "FY 2024-12-31: 37.93%", or "Previous:" with nothing after it, read "Previous: No value" (fin-ui
  `labelled`, a full-width colon in Chinese).

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Chip state changes (all ready, some not loaded, no envelope) | Instant swap of the facts line; the row keeps its height and the next row its Y | Identical |
| A newer rev replaces the chip (a block retry, a patch) | Instant: the title and facts draw again in place; the List replaces the row under the same `r<n>` key | Identical |
| The chip: hover, press and focus | `hover:bg-accent`, `motion.color`, `active:opacity-80`, `focusRing` | `motion-reduce:transition-none` |
| **Check for updates…** and **Retry**: hover, press and focus | `Button` `motion.press` (`duration-150`, scale `0.97`), `FOCUS_RING_CLASS` | Press scale and transitions are off |
| Full view opening or closing, window at least `1100` pt wide | As §12: instant conditional mount in its document tab (§23); no slide | Identical |
| Full view opening or closing, window narrower than `1100` pt | `Sheet` from the right, with Escape and backdrop dismissal | `dialogAnimation()` resolves to `"none"`: the `Sheet` appears and leaves at once |
| The window crosses `1100` pt while the full view is open | Instant: the view moves between the inspector column and the `Sheet`, keeping its Report / Data tab and its selected report tabs | Identical; the `Sheet` settles at once |
| Payload loading, failing, or a new rev arriving | Instant: a "Loading report…" line with `Spinner` in place of the tab content, then the content; a failure is `role="alert"` text with **Retry** (`refetch`); the header stays | `Spinner` is static under `reduceMotion()`; the text stays |
| Report / Data tab switch, and a `tabs` node's tab switch | `Tabs` sliding `bg-background` thumb indicator and `TabsTrigger` `motion.color`; the content swaps at once | `motion-reduce:transition-none`; selection stays explicit via `accessibilityState={{ selected }}` |
| A `grid` reflows between its columns and one column | Instant, on its measured width (`onLayout`); no layout animation | Identical |
| A block retry (a block registry that can run a block again) | `Button` `loading` while `thread.retryReportBlock` runs; the block swaps at once when the new rev's payload lands; a refusal is muted text under the block | The spinner is static; the swap is instant |
| `AiNarrative` and data block bodies | Static; finance bodies keep their own chart behavior (§12, §15) | Identical |
| Drag / swipe / throw | None in the card or the view | N/A |

- **Filter bar** (ADR-056 D16, #2798): `filter_bar` sits directly under the root, as a wrapping row of filters, each a
  `muted-foreground` label and a `ToggleGroup` of `outline` `sm` toggles (3 options or fewer; a pressed toggle stays
  pressed, so a filter always has a value) or a `sm` `Select` (more options). The view starts at each `defaultValue`;
  the values live in the store with the open document, like the tab panels, so they survive the move between inspector
  and `Sheet`. A change shows or hides elements by `visibleWhen` (L1's `visibleReportElements`) at once, with no motion
  and no Host call; the Data tab lists every block whatever the filters show. L1 refuses a spec in
  which a filter value empties a container, so no value shows a blank section.
- **Export CSV** (ADR-056 D17, #2798): the download icon button in the header row while the Data tab shows. It asks the shell for the
  system save dialog (`shell.saveFile`); the saved path, or why the save failed, follows as `muted-foreground` `text-xs`
  under the header row's end. A cancel shows nothing. The file holds every table of the Data tab, each figure as its unscaled
  number.
- **Print** (ADR-056 D18, #2798): the printer icon button (tooltip "Print…") in the header row while the Report tab shows. It writes the
  report as a self-contained HTML print document (`reports/print.ts`) and asks the shell to open it in the default
  browser (`shell.print`), whose print dialog prints it or saves a PDF; "Opened in your browser…", or why it failed,
  follows as `muted-foreground` `text-xs` under the header row's end. The document is the Report tab on paper: always light
  (the light token values), the filters at the values the view shows and named at the top, every `tabs` panel under
  its label, grids in one column, `AiNarrative` as a tinted block with its left rule and "AI interpretation" label,
  and each data block as its drawing, its Data tables and its Data as of. A chart block (#2819) prints its chart
  above its tables as inline SVG, drawn by fin-ui's `renderChartSvg` from the snapshot in the shape it has on screen,
  `price_trend` with the overlay and lower pane its props pick. A card block (`MetricCompare`, `Shareholding`,
  `ChangeList`, `EventTimeline`, `KpiStrip`, `ValuationSensitivity`; fin-ui#94) prints fin-ui's projection of the card
  in place of its tables, which would repeat its figures; a `MetricTable` prints its tables. A drawing that fails
  leaves the block's tables. The finance plugin's `printFigure` makes that choice for the print and read-only pages
  alike. The SVG takes the light tokens as literal colors (`paperColor`, since its presentation attributes cannot read
  `var(--…)`), the reader's locale and price convention, and inherits the page font. Model text is escaped, Markdown keeps no HTML, images or
  links, and the page loads nothing and runs only its print script.

## 23. Workspace IA & Motion Inventory — All, threads, right panel tabs, thread cards (#2711, ADR-057 phase 1)

Written before the phase 1 page code (`ShellSidebar.tsx`, `BoardScreen.tsx`, `ConversationScreen.tsx`,
`ThreadCard.tsx`, `ThreadList.tsx`, `Inspector.tsx`, `store.ts`). It replaces the inspector tabs and the centre header
of §16 and moved §17's Activity tab under Profile (retired 2026-12-06, §17). The design reference is the "改版 v2" board (V2-Main).

A Bot's main conversation (`main`) coordinates its work. Each task is a thread of that same Bot (§24, §42).
An executor can continue work in place with `continue_thread` (ADR-0083). For work across Bots the owner can
forward a message (§24) or post to a channel's topic board (BBS, §38). Each called Bot uses its own `main` and tasks.

- **Status is the Host's.** `board.view` returns every thread with its status and a structured reason, already
  grouped in the order Needs you → Working → Ready for review → Waiting → Idle → Resolved
  (`src/host/threads/project.ts`, K8's `threadStatus` over one ledger snapshot, §24). All omits Idle threads and archived Bots; a
  Bot's Threads tab lists every group. The UI never derives a status; it maps a
  status to a Lucide icon in its status token and words (`STATUS_ICONS`, the Claude app's Projects scheme, owner
  2026-12-05; tokens in `src/ui/README.md` § Thread status): Needs you `circle-alert` `status-attention`; Working
  `loader-circle` turning, `status-working`; Ready for review `circle-dot` `status-review`; Waiting `circle-pause`
  `status-idle`; Idle `circle-dashed` `status-idle`; Resolved `circle-check` `status-review`. The icon is never read
  alone: every row's accessible label says the status and its reason in words. A group is not drawn while empty.
- **Selection** (`store.ts`): `selectedBotId()`, or the overview (`boardShown()`). With a Bot selected the centre
  shows its `main` (owner 2026-12-08: "the user can talk to the Bot, or directly to a thread"); `panelThreadId()` is the
  thread the right panel's Threads tab shows (null: its list). Choosing a Bot opens its `main`; a thread row, card or
  the activity pill selects its Bot and opens that thread in the right panel's Threads tab. Over the overview (owner
  2026-12-10) a thread of any Bot opens in the right panel and the centre stays on the overview: `selectedBotId()` is
  then that thread's Bot, `centreBotId()` stays null (the sidebar and the Bots menu mark no Bot), and ‹ Back returns the
  panel to every Bot's list; a `main` row opens its Bot. A channel (§38) keeps the same every-Bot panel
  (`allBotsPanel()`). Another Bot takes the panel's thread and the documents away.
- **Left pane** (`w-60`, §16's frame): the `…` and `+` row, the search field, then **Summaries** (概览; `Item` with the
  `layout-dashboard` icon; trailing `warning` `Badge` `! n` while threads need the owner, its label "n need you"), then the
  **Bots** header and the plain Bot list (§16, §17; no pinned avatar grid). The footer is unchanged.
- **Centre, the overview** (owner 2026-12-10: "All 应该是 summaries", design board A in
  `/mnt/project-files/overview-design/`; `BoardScreen.tsx`): header "Summaries", then one column (`max-w-3xl`) that is
  never empty while a Bot is listed (no Bot: `NoBotsHero`):
  - a serif greeting for the hour (morning, afternoon, evening, night) and one muted sentence on where things stand from
    the Host's group totals ("3 Bots at work: 2 in progress, 1 needs you, 1 result to look at"; nothing running, waiting
    on the owner or ready: "Nothing needs you right now.");
  - **For you** (only with any): the inbox, §30;
  - **Your Bots**: one pressable row per listed Bot (opens it): avatar, name, role badge and when it last spoke; what it
    does now with its status icon (its `activity`: "Working on X · 2/5", "Needs you: X", "Waiting: X"; else a thread
    ready for review: "Done: X, ready for you to look at"; else Idle); its latest words (its last reply, or "You: …" for
    the owner's last message) at the reading size, two lines at most; then its facts on one muted line: threads in
    progress, needing the owner, to look at, done today (resolved since local midnight), and its next routine today;
  - **Recent results** (only with any): up to four artifact tiles, each Bot's newest taken in turn (`bot.library` of
    every listed Bot, read while the overview shows), with the Bot's avatar and name; a tile opens the artifact beside the
    overview (an artifact of `main` opens its Bot);
  - **Coming up today**: every listed Bot's active routines due before midnight (`routine.list` of each, read while
    the overview shows), soonest first, at most 5: clock time, title, Bot; a row opens the routine's thread. None: one
    muted line.
- **Thread groups and rows** (`ThreadList.tsx`, the Claude app's Projects list): each group is a `Collapsible` whose
  heading (`CollapsibleTrigger look="heading"`: "Working · 2" in small muted words, a chevron after) opens and closes
  it; every group starts open but Resolved, and `store.ts` keeps the owner's choice per list. Each row is an `Item`:
  the status icon; the title with how long ago it last changed (`formatAgo`: "now", "12m", "10h", "3d") and, while it
  is ready for review, a `status-unread` dot (an unseen result); the latest status in one muted line (with the Bot's
  `BotAvatar` `xs` and `"Bot · reason"` on All, or the reason / Bot's status note in a Bot's tab); then, on a branch line, what hangs off the thread: the
  Bot's todo progress (`list-checks`, `3/5`) and pending approvals (`circle-alert`, "1 approval pending").
- **Centre, a Bot**: the header row adds the **activity pill** after the Agent pill: the Host's `activity` for the Bot
  (the thread that is working, else the first that needs the owner, else the first that waits), drawn as a `Badge`
  with the status icon and "Working · title" / "Needs you · title" / "Waiting · title"; none while every thread is idle. It
  is a polite live region and a button that opens that thread (in the right panel). Under the header is always
  `main`'s conversation and composer: there is no Back to Main.
- **Thread cards**: the threads one Turn opened show as task references under that Turn's reply, §30.
- **Right panel** (closed by default, `mod+alt+i`; §16's width rule; dragged between 320 and 960 pt, the centre keeping
  400 pt, so it holds a whole conversation, owner 2026-12-08): a browser-style tab strip in the
  title-bar row (owner 2026-12-05: "closable tabs, like a browser; users open several documents"), `TabsList
  variant="chips"`, then Widen / Narrow and Close at the right:
  - **Pinned tabs** **Threads** (`list-checks`, with a `secondary` count of threads that need the user or wait for
    review) and **Library** (`library-big`), `mod+alt+1..2`: icon only, as a browser's pinned tabs, their names in a
    tooltip and their labels. They never close.
  - **A thread in the panel** (owner 2026-12-08, the Claude app's Projects Threads panel: "子线程可以在右侧panel展示，用Back回退到线程主面板，这样可以两侧一起看"):
    a task row, task reference, activity pill or **Open task** opens a task in place of the list in the Tasks
    tab. New Task, Previous / Next Task, Forward to a task and Open after sending with `@` use that same panel.
    The panel shows one task at a time. The centre keeps the main conversation, overview or channel
    topic in view. The owner can read the task transcript and write directly in its composer. `ThreadChat.tsx` shows
    ‹ Back ("Back to tasks"), title, Rename, Close / Reopen, status and progress. A task with a parent shows
    "Opened from" and a link to that parent. The Host supplies the task through `board.view` when it opens and on
    each reload. ‹ Back returns to the list while the task keeps running. If the Bot no longer lists the task,
    the panel says so under ‹ Back.
  - **Closable tabs**, after them: one per opened document (a widget's detail panel, §12, or a report's full view,
    §22), in the order opened, with its kind's icon (`file-text` report, `layout-dashboard` widget) and its tile's
    title (§29); then **Preview** (`eye`, `mod+alt+3`, Show in Preview) once opened. Opening a document that has a tab
    selects that tab; at most 8 documents keep a tab, the oldest leaving first. Each tab's ✕ (labelled "Close
    <title>") closes it: a shown tab hands over to its right-hand neighbour, else its left; the last one shows the
    pinned tab under it and gives the focus back to the document's opener (§12). A document's own Close does the same.
    Documents belong to their thread (`main`, or the panel's thread): a tab leaves when its item leaves that thread's
    transcript (a clear), when its thread leaves the panel (‹ Back, another thread), or with the Bot.
  - **Fitting** (`stripFit.ts`, ADR-0073 D5's tiers, one rule for every closable tab, documents and web pages alike):
    ✕ shows on the selected tab and under the pointer only. Titled while they fit: the selected tab `min-w-28`–`max-w-40`
    (112–160 pt), the others `min-w-20`–`max-w-30` (80–120 pt), narrowing between the two as tabs are added, titles
    cut with an ellipsis; then the others as icon tabs (`w-9`, the title in the tooltip and label) while the selected
    one keeps its title and ✕; past that, as many as fit beside a `⌄ n` overflow menu that lists every closable tab
    (checked: the shown one), keeping the selected tab in view. The pinned tabs and `+` never narrow. Widen gives the titles room again. The panel opens from the conversation or board header's panel button, which
  hides while the panel shows; Close returns the focus to it. The Bot's name heads the Library tab.
  - **Over the overview** (owner 2026-12-10): the same two pinned tabs for every Bot, never "Select a Bot". With more
    than one Bot, a row of chips (**All Bots**, then one per Bot) shows only that Bot's threads and artifacts. Threads:
    the overview's groups (the Host leaves out idle threads and archived Bots), each row naming its Bot as `ThreadList`
    `withBot` draws it; none: a quiet "No threads are running." A row opens its thread here under ‹ Back while the
    centre stays. Library: every listed Bot's artifacts by thread (each thread heading "Bot · thread"), with the same
    search and kind chips. The Threads tab's count is every Bot's threads that need the owner or wait for a look.
  - **Threads**: everything the Bot does, as task status only (owner 2026-12-05, 2026-12-06): a `destructive` alert
    line while its MEMORY.md is over its limit (tasks fail before they start), **Routines** (as the Grok app lists a
    Bot's routines), **Suggested** while it observes (one `Card` of rows, what it would have done, newest first; not
    drawn without any; `bot.autonomy` read while Threads shows), the artifact carousel with View all of `main` (§29),
    then the selected Bot's groups, as on All but without the Bot name; `main`'s row is selected. A row opens its thread
    here, under ‹ Back. No form or setting sits here: New thread is the conversation header's.
    - **Routines** (`Routines.tsx`, #2713, ADR-057 D8): one `Card`, an `ItemSeparator` between rows, one row per open
      routine: a muted `clock` (a `destructive` dot on it when it did not start last time; one line under the row says so and when),
      the title, and its schedule on one muted line (`Weekdays at 6:25 PM (zone)`; `· Paused` while paused; the next
      run is in the row's label). The row opens the routine's thread. At its
      end a `Switch` (on: runs; labelled "Run <title>") pauses and resumes it, and `⋯` opens a menu whose
      destructive End stops it for good after `confirmAlert`. `routine.list` is read only while Threads shows a Bot.
      None: one muted line. The Bot creates and edits routines itself; nothing here adds one.
  - **Library** (owner 2026-12-06, the Grok app's Bot page; was Profile): the Bot's `BotAvatar` (`size-12`), name and
    role, centred, with Edit Bot… (`settings` icon button, `mod+e`) at the top right, then the Bot's artifacts (§29),
    with no sub-tabs (owner 2026-12-06: what the Bot does is the Threads tab's). `bot.library` is read only while it
    shows; a carousel's View all opens it. No setting sits here: role, persona, Act on its own,
    toolsets, skills, folders and files, connectors and memory are the Bot's settings tab's (§14a) only.
  - **<Bot> settings** (owner 2026-12-07, board P-EditBot; replaces 2026-12-06 "settings in the Edit Bot sheet only"):
    a closable tab (`inspector-tab-settings`, `settings` icon, first of the closable tabs) that Edit Bot (More, the
    Library's button, `mod+e`) opens for the selected Bot (`store.ts` `openBotSettings`); its ✕ goes back to Threads.
    `BotSettingsPane.tsx` holds 资料 / 工具 / 记忆 / 文件 sub-tabs (`bot-settings-tab-*`) and no Done: switches,
    pickers and ticks save at once; name, role and persona save once typing rests 800 ms, on a sub-tab switch and when
    the tab closes; an emptied name or role is not saved and says so. One polite line at the end says Changes save as you
    make them / Saving… / Saved. / Not saved: <reason>, and a refused change shows the saved value again. 资料 holds
    name, role, persona, the AI picker (with Check again and its status), **Act on its own** (`bot.autonomy` read when
    the tab shows, `bot.setAutonomy` at once) and Archive Bot… (asks once more, then closes the tab). 工具 holds
    connectors, toolsets and skills, read when it first shows; a colliding toolset selection is flagged and not saved.
    记忆 is the memory panel: what the Bot remembers, then **Tidy up memory**: a switch, off until the owner turns it on,
    with one line that it uses AI quota; while it is on, the hour and the time zone. The zone is this computer's; a Bot
    set up in another zone keeps that one, and only then there is a choice. Off and on again keeps the hour. Each change saves at once
    (`bot.setDreaming`). Below: when it last tidied and what the Bot said it did, or why the night was left out, then the
    next time. 文件 is **Folders and files**:
    - **Folders and files** (`BotResourcesPanel.tsx`, `SheetSection`): applied at once (the native
      picker hands the Host a path); `bot.resources` is read while the settings tab is open; a new Bot shows one
      muted line that they come once it exists. One `Card` row per resource, oldest first: the name (truncated), a quiet Folder / File
      `Badge`, a warning Missing `Badge` when the folder or the Bot's copy is gone, and the path (muted, truncated). A
      folder row has a Bot can edit `Switch` (off: read only); a file row says Read only. Unlink / Remove asks through
      `confirmAlert` first. Under the list, Link Folder… and Add File… open the native pickers (`shell.pickFolder`,
      `shell.pickFile`); a folder links read only. One muted line says the Bot asks before commands and other tools
      while it has any. A Bot whose model cannot enforce a file scope (not Pi) shows its list and a warning `Card` in
      place of the buttons. A refusal shows under the section in words chosen by its code.
  - **Documents**: at `1100` pt and wider, Expand, Open report and an artifact tile open the document in its own tab;
    another tab hides it without closing it (§12's focus rules), and pressing its tab shows it again on the tab
    (Chart / Data, Report / Data) it was left on.
  - **Preview**: the external operations (§26) of the thread in focus (the right panel's thread, else `main`). The
    browser is never embedded (ADR-052 D2).

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| All / Bot row hover, press and selection | `Item` `motion.color` (`duration-100 ease-out`) on the selected `bg-sidebar-accent` row; the centre swaps at once once its `board.view` read lands | `motion-reduce:transition-none`; selection explicit via `accessibilityState={{ selected }}` |
| All's need-you `Badge` appears, changes or leaves | Mounts and unmounts at once on the next `board.view` read; the row keeps its height | Identical; count and words always shown |
| Board and Threads groups: a thread moves between groups | Rows re-render keyed by thread id; a row leaves one group and appears in another at once, with no enter or exit animation; a group with no rows is not drawn | Identical |
| Thread group open / close | `Collapsible` (`Collapsible reveal={!reduceMotion()}`), the heading's chevron turns (`duration-200`); Resolved starts closed, the rest open; the open state stays in `store.ts` per list | `reveal={false}`: opens and closes at once |
| Thread row or card pressed | `Item` / `Card` press (`motion.color`, `active:opacity-80`); the thread's tab mounts and shows at once, its conversation swaps in when its read lands; the centre stays on `main` | `motion-reduce:transition-none`; identical swap |
| Thread card status change | Icon and text swap in place; fixed height, no layout shift | Identical; status never relies on color alone |
| Activity pill appears, changes or leaves | `Badge` mount and swap at once; polite live region announces the new text | Identical |
| Right panel tab switch (`mod+alt+1..3`, the tabs, the overflow menu) | `TabsList variant="chips"` sliding raised `bg-card` indicator and `TabsTrigger` `motion.color`; the body swaps at once | `motion-reduce:transition-none` |
| A closable tab opens or closes | Mounts or unmounts at once at its place in the strip; the other closable tabs share the width again (titled → icon → overflow menu) in the same layout pass; the indicator slides to the selected tab | Identical; no slide |
| Right panel widen / narrow | The column jumps between its width and the widest the window allows (up to `960` pt, the centre keeping `400`) in one layout pass; the width is kept like a drag | Identical |
| Expand opens a document tab; its ✕ shows the neighbour | Instant swap of the panel body; focus rules of §12 | Identical |
| Drag / swipe / throw | None | N/A |

## 24. Bot threads — owner threads, close and reopen, forward, queue and review (#2712, ADR-057 phase 2)

K8 stores each thread as a `Thread` with origin `main`, `owner`, `bot`, `routine` or `watch` (ADR-0057).
A Bot's `main` opens its own tasks with `open_thread`. The Host associates each transcript row, widget and
report with its thread. The renderer treats thread IDs as opaque.

- **Continuing a task.** An executor's `continue_thread` starts another Turn in the same open thread under the
  same root and budget (ADR-0083). The task keeps its row and transcript. The continuation request has no separate
  prompt row. The coordinator and watch hits cannot request a continuation.
- **Status and reason (ADR-0057 D9).** `src/features/threads/copy.ts` displays the reason that the Host gives. Examples include
  “Waiting for its turn” (no places are counted), “This didn't finish”, “This computer did not take the task”, “The answer got lost”, “Waiting for
  you to allow a tool” and “Waiting: this computer is busy with other work”. A failed Turn in `main` shows this way too. A
  block without words of its own reads “Can't run right now”; a code never shows. A routine can show its next run and a watch its last or next
  check. Without a structured reason the model's status note shows. The pending approval count is a separate fact.
  Only a truncated list shows a count of additional tasks at the end of its status group.
- **Ready for review** ends when the owner sees the thread: the centre (`main`) and the right panel's thread mark it viewed
  (`thread.markViewed`) once for each Turn end that made it ready; a failed mark is tried again on the next view.
- **New task.** The conversation header's `ghost` icon button (`square-pen`, "New task", before the More menu)
  and New Task… open a `Dialog` with a title `Input` (1 to 80 characters, K8's limit), focused, and Cancel / Create.
  Create opens the thread (`thread.open`, keyed by a
  request id kept until the Host answers, so a retry opens no second thread), shows it, and starts no Turn. A refusal
  (the Bot's open-thread limit, an empty title) shows in words below as `role="alert"`, keeping the title open.
- **Composer**: every thread takes the owner's input, `main` included. A closed thread shows one muted line above the
  composer ("Closed. Sending a message reopens it.") and an `outline` `sm` Reopen. The owner's message to a closed thread
  reopens it and then sends (`thread.reopen`, then `thread.send`, ADR-057 D7); a retry finds it open and only sends.
  Nothing the close disposed of comes back.
- **Thread row**: `ghost` `sm` Close on an open thread, Reopen on a closed one; Close disposes of the thread's open
  work (ADR-0057 D7). Its queued Turns and unanswered questions end, and a question card then says "The task closed
  before an answer." A thread a Bot opened names its parent under the row ("Opened from" and a `link` button that opens it).
  `main` stays open. A running routine or an active watch can prevent a task from closing. The app explains why.
- **Clear context** (More menu) clears the Bot's `main`, the centre's conversation. **Stop** (Escape, the composer's
  Stop) stops the oldest open Turn of the thread whose message field last had the focus (`main` by default).
- **Message actions** (owner 2026-12-11): a row of muted `icon-sm` ghost buttons under every input (right-aligned) and
  reply: **Copy** (`copy`, "Copy message") puts the message on the clipboard as plain text (the bubble menu's Copy) and
  turns into a `check` while the system confirms it took it, then Forward when the message can go elsewhere.
- **Forward (ADR-0057 D7).** For a message the owner can forward, the `DropdownMenu` offers the Bot's other
  open tasks first, then each other listed Bot's `main`. Choosing a target forwards the message and opens its
  destination. A failure shows once above the transcript as `role="alert"`.
- **Channel topics (BBS, §38).** When a Bot names another Bot with `@Name` in a topic reply, the Host forwards the
  reply to the named Bot's `main` with Bot authority and the topic context as a note. The two-call limit counts
  recipients across all Bot replies to the latest owner post. Each Bot coordinates its own tasks.
- **Quoted prompts.** `../src/host/conversation/service.ts` supplies the prompt origin to `Transcript.tsx`.
  A `forward` quotes the message, credits its author (the owner or a Bot) and names the source conversation when
  available. The sender's optional note follows separately. The `routine` and `watch` prompts read “Routine run”
  and “Watch hit”. These quoted blocks use a muted label, `border-l-2` and a Markdown body.
- **Between threads** (owner 2026-12-08, "线程之间的会话，最好默认收起，用户点击再展开，不然会混乱").
  The opening request (`thread_open`, “The Bot opened this task with”) and later messages from `main`
  (`thread_message`, “Message from the Bot”) start folded to one line with a muted preview. Pressing the line
  (`conv-row-<key>-toggle`, `expanded`) turns the chevron and reveals the full text. For a `thread_report` the Host
  extracts the title, status and summary of each task. The collapsed label shows the title for one task or “n tasks”
  for several. Expand it to read the summaries and use **Open task** to see the work in the right panel (§42).

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| New thread dialog opens / closes | `Dialog` of §12's overlay rules; the title field takes the focus | Identical |
| Close / Reopen | `Button` `ghost` `sm` with its spinner while the command runs; the closed line shows or goes at once on the next view | `motion-reduce:` press scale `1.0`; identical swap |
| Forward menu | `DropdownMenu` popover of §12's overlay rules; the target thread swaps in at once | Identical |
| Ready for review clears on view | The status words and glyph swap in place on the next view | Identical |


## 25. Composer `@thread` and thread shortcuts (#2716, ADR-057 phase 6)

Written with the phase 6 code (`Composer.tsx`, `mention.ts`, `NewThread.tsx`, `store.ts`, `desktop.ts`). The V2-Main
board's composer reads "Message …, or @ a thread": `@` writes to one of the Bot's threads directly, without going
through the thread shown (often `main`, the coordinator).

- **What `@` offers**: the Bot's other open threads, `main` included when another thread shows, most recent first. They
  are the same-Bot entries of the thread's forward targets (`board.view`'s `forwardTargets`, §24), so the composer and
  Forward offer one list; the Host caps it at the 8 most recent. Other Bots' threads are not offered: writing to another
  Bot is Forward's (§24) or a channel topic's (§38). A Bot with no other open thread offers nothing, and its placeholder stays
  "Message".
- **When the list shows**: while the field has the focus and its text ends with an `@` at the start of a word (the
  text's start, or after a space or an opening bracket) followed by at most 80 characters on one line (K8's title
  limit; titles hold spaces). It lists the threads whose name starts with the query, then those that contain it, case
  ignored; an empty query lists every one. `bo@example.com` is no mention. With no match the list does not show, so an
  `@` that names no thread is plain text.
- **The list**: rows above the field (`Item`, the highlighted one `selected`), labelled "Write to …", in a polite
  live region; the field's hint names the keys. While it shows it takes Up and Down (move the highlight, wrapping),
  Return and Tab (choose), and Escape (close it until the text changes) from the field (`keymap.bind` with
  `overFocused`), and counts as an overlay, so Escape closes it before Stop Turn can act (§16).
- **Choosing** removes the `@query` from the text and makes the thread the message's target: a `primary` `Badge`
  "To …" above the field with a × `Button` (`size="icon"`) ("Don’t send to …"); Backspace in an empty field drops it too. The
  placeholder and the field's label read "Message “…”". Return sends to the target (`thread.send` with its thread id;
  a retry of the same text to the same thread keeps its action id). The thread written in stays; a muted line
  "Sent to “…”." with an Open link (opens it in the right panel; polite live region) confirms it until the next text is typed.
- **Shortcuts** (Shortcuts board, D15; `mod` is Command on macOS and Ctrl elsewhere, labels through `shortcutLabel`):
  File › **New Thread…** `mod+t` (the selected Bot can take commands): opens the New thread dialog with its title
  focused. View, after the panel
  tabs: **Show All** `mod+0` (checked while All shows), **Previous Thread** `mod+shift+[` and **Next Thread**
  `mod+shift+]` (the tab-switching keys of macOS apps), which walk the Threads tab's rows in its order (only open
  groups, without `main`: the centre's) from the right panel's thread, open each in its tab, stop at either end, and
  step from no thread or one the tab does not list to its first or last row. There is no Back to Main: the centre is
  always `main` (owner 2026-12-08). All are `when: "auto"`, so they work while the composer has the focus; the `…` menu on Windows and Linux lists
  them with the same labels (`⇧⌘]`, `Ctrl+Shift+]`). Option-Command-Up and Down were tried first and dropped: text
  fields keep them (they move the caret), so they did nothing while the composer had the focus.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Completion list appears, filters, leaves | Rows mount and unmount at once above the field (no popup chrome, no slide); the field keeps the focus | Identical |
| Highlight moves (Up / Down) | `Item` `selected` fill swaps with `motion.color` (`duration-100 ease-out`) | `motion-reduce:transition-none`; the selection stays in `accessibilityState` |
| Target chosen or dropped | The "To …" `Badge` mounts or unmounts at once; the placeholder swaps | Identical |
| "Sent to …" line | Mounts at once in a polite live region; leaves when the next text is typed | Identical |
| New Thread… (`mod+t`) | The right panel opens on Threads (§23's instant mount) and the form swaps in with its field focused | Identical |
| Previous / Next Thread, Show All | The thread's tab shows at once and its conversation swaps in when its read lands; Show All swaps the centre (§23) | Identical |
| Drag / swipe / throw | None | N/A |

## 26. External operations — confirmation cards, Preview and Settings › Browser and computer (#2714, #2882, ADR-058)

Written before the page code (`ConfirmCard.tsx`, `EffectPreview.tsx`, `EffectShot.tsx`, `EffectsRows.tsx`,
`copy.ts`, `store.ts`). A Bot never holds a browser, desktop or Cloudflare tool: it proposes a confirmation card (K8's
`confirmable_action`), the owner confirms it, and a separate process runs it (ADR-058 D1). The card is the one place the
owner says yes, so it shows everything that will run, in words, and nothing the model wrote is shown as the Host's.

- **Where a card shows.** Every K8 card of a thread shows in its transcript after the reply of the Turn that proposed it
  (`k<cardId>`, ADR-057 D4a), and folds with that Turn. The Host gives the card's phase (Waiting for you, Declined,
  Expired, Starting, Waiting for the browser or desktop, Running, Done, Stopped on a step, Failed, Cancelled, Not
  sure if it worked) and its subject already parsed: a `browser_run` or `desktop_run` draft, a watch change, a data key write, or
  another action. The renderer never parses a draft.
- **Card anatomy** (`ConfirmCard`): a `Card` (card radius, `max-w-xl`); a pending card takes the `warningOutline`
  tone like a tool approval (§19). A header line with the glyph and the title ("Use the browser", "Operate Notes", "Create
  a watch", "Write a data key to your Worker"), then the subject in words, then the Bot's own note, quoted and labelled
  as the Bot's ("Bot's note"), then the state line, then the buttons.
  - **Browser**: the sites the run may reach, as a list in `font-semibold` (ADR-058 D2: shown prominently), one line
    "Pages outside these sites stop the run", where it starts ("Continues on the page it last saw" or "Starts from a
    blank browser"), and the numbered steps: Open url, Click the “Add to cart” button, Type “text” into the “Quantity”
    text field, Press Enter, Choose “value” in the “Size” list, Scroll down, Wait 2 s, Go back, Look at the page. A step
    names its element as the card's `basedOn` observation showed it to the Bot: its role and name, which the Host reads
    from that observation (`targets`). A ref the observation did not show, or a `fresh` card's, reads "an element"; the
    ref itself is never shown (#2838). One muted line says the Bot's threads share this browser's sign-ins (D6).
  - **Desktop**: the app, a warning line "It acts as you in App, on your own screen" (D6), where it starts, and the
    steps: Bring App to the front, Click the “Save” button, Type “text”, Press Return, Scroll, Wait, Look at the window.
    A click names its element the same way as a browser step.
  - **Watch** (ADR-059 D9): the watch title, its source and parameters, the condition, how often, the window, sustain
    and cooldown, and for a new or changed watch the dry run: the current value and its time, whether the condition
    holds now, the next check, the usage estimate and the D10 disclaimer (the same words as Settings, §21).
  - **Data key**: "Write the data key NAME from this device into your Cloudflare Worker. The value never passes through
    the Bot."
  - **Another action**: its name and the draft as selectable `font-mono` JSON.
- **Buttons.** Pending: Decline (`secondary`) then Confirm (`primary`), right-aligned; Decline takes the focus once per
  card while the message field does not have it, so a held Return can only decline (§19). Above the expiry, the card's
  `undoability` from the Host (#2847) reads "This can be undone afterwards." (`undoable`, such as pausing or resuming a
  watch) or "This can’t be undone." (`not-undoable`, such as removing a watch or writing a data key); `unknown` (creating or
  changing a watch, another action) adds no line. The expiry shows as "Expires
  at 3:04 PM". Starting, Waiting for the browser and Running: Stop (`outline`, `thread.cancelCard`); Stop says what it
  means: a run that has started may already have changed something. A refusal (expired, already decided, no longer
  running) is `role="alert"` text in the card, in words chosen by its code.
- **Result.** A settled browser or desktop card shows its steps with a glyph each (`✓` done, `✕` stopped here, `○` not
  run) and the stop reason in words (the page left the allowed sites, an element it had not seen, the page changed since
  the Bot looked, the run took too long, stopped by you). An unknown outcome says that some steps may have run. "Show in
  Preview" opens the right panel's Preview on this thread's operations.
- **Why it failed, where to look.** The state line of a failed card is one plain sentence: what happened and, where there is
  something to do, what to do. The Host gives a code (`CardFailureCode`); codes that mean the same for the owner share one
  text, and an unknown code reads "Failed: nothing ran". The code and the English text of the Host never show. A card with
  an unknown end has a second line that says where to look: Settings › Connections, Settings › Tools, the list of Bots, or
  the folder of the file.
- **Thread status** (§24's reasons): a card waiting on the owner reads "Confirm an operation"; a running one reads
  "Running: browser on example.com", "Running: Notes", "Running: watch change" (ADR-058 D3), and "Waiting for the browser"
  while another card of the same session runs first (D6).
- **Preview** (§23's closable tab): Preview shows the shown thread's external operations, newest
  first. Each run is a `Card`: its title and phase, then each step as one row with its glyph and words, and under a
  step its screenshot (`EffectShot`). Above the runs, the session: "Browser for this Bot: open" or "Desktop: open" with
  Close (`effects.closeSession`); closing ends the session, and the next card starts fresh. With no run, one muted line
  says what Preview shows. Nothing is embedded or streamed (ADR-052 D2).
- **EffectShot**: the one `Image` that shows bytes the Host passes (`effects.shot`, ADR-058 D8): a canonical PNG the
  runner encoded, never a model, page or Markdown image. It loads on mount, keeps the image's aspect ratio in the
  panel's width (`w-full`, height from the PNG's size), and has the accessible label "Screenshot after step n". Loading
  shows a `Spinner`; a missing shot (dropped by the runner, or `previewUnavailable`) shows "No screenshot".
- **Needs permission** (#2882, ADR-058 D7): a computer run macOS stopped because the app may not control the computer
  yet (`needs_permission`) says so on the card in `text-warning` words, with **Open System Settings** (`outline`), which
  lists the app in the Accessibility pane and opens it (`shell.requestComputerAccess`). In Preview, a computer step
  without a screenshot while Screen Recording is off says why, with **Open Settings** for that pane.
- **Settings › What Bots can do, browser and computer rows** (§21's page frame, the `abilities` page; design canvas board P-Effects, page
  普通人版 · 12-07): written for ordinary people, so no program names, paths or commands. Two rows, each heading its
  section (Going online, Using your computer), each a bold title, one plain line and a trailing `Switch` (both on by default):
  **Let Bots use a browser** (each Bot's own blank browser, never the owner's) and **Let Bots use apps on this
  computer** (acts as you, asks before every action). Under a switched-on row its programs' state: Ready (`text-success`
  check), Getting ready (`Spinner`, the first time downloads), Couldn't get ready with **Try again**
  (`effects.retryInstall`), or not available on this computer. On macOS the computer row adds a small bordered list:
  Accessibility (required) and Screen Recording (optional, Preview's screenshots), each Allowed (`success` badge) or
  **Open Settings** (`default` for the required one, `outline` for the optional one) with Needs your OK (`warning`
  badge) beside the required one, then one hint line that System Settings opens with the app already listed and this
  page changes by itself; the list re-reads `shell.computerAccess` every 2 s while it shows. Turning computer use on
  opens the Accessibility pane when it is still missing. Below, **In use now** (only while something is open): each
  Bot's browser and the computer, with its state, what it runs and how many wait, and Close.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| A card appears or changes phase | Instant mount and swap in place on the next `board.view` read; the state line is a polite live region; phase is glyph plus words | Identical |
| Confirm / Decline / Stop running | Both buttons disabled, the pressed one `Button loading`; a refusal shows `role="alert"` text; the card swaps when the view reloads | Spinner static under `motion-reduce:`; states explicit in text |
| Show in Preview | The right panel opens on Preview at once (§23) | Identical |
| A screenshot loads | `Spinner` until `effects.shot` answers, then the `Image` with `fadeDuration={0}` | Identical |
| A switch flips, Try again, or a permission changes | The switch is disabled while `effects.setEnabled` runs; the state line is a polite live region and swaps in place; a permission badge swaps on the next 2 s read; a failure is `role="alert"` text under the row | Spinner static under `motion-reduce:`; states explicit in text |
| A session opens, runs or closes | Rows swap at once on the next read | Identical |
| Drag / swipe / throw | None | N/A |

## 27. Live thread status: the working spinner and todo progress (#2751)

Written with the code (`threads/StatusGlyph.tsx`, `ThreadCard.tsx`, `ThreadList.tsx`, `ConversationScreen.tsx`). The
reference is the Claude app's Projects thread list (owner 2026-12-05): a spinner while the work runs, a green mark when
it is done, and the plan's `done/total`.

- **Working turns.** Wherever §23's Working icon shows (board and Threads rows, thread cards, the thread row under the
  header, the activity pill) it is Lucide's `loader-circle` in `status-working`, turning (`animate-spin`). Every other
  status keeps its static icon (§23). The icon is decorative: the row's label already says "Working".
- **Progress.** The Host's `progress` (`done/total` of the Bot's own todo list of the thread's newest work, from its
  harness's todo tool; never a status) shows as muted `tabular-nums` text: on the branch line of board and Threads
  rows (after `list-checks`), after the title on a thread card, after the status in the thread row, and after the
  title in the activity pill ("Working · title · 3/6"). It is not drawn without one. Screen readers hear "3 of 6
  steps done" as part of the row's, card's, pill's or status's label; the drawn digits are hidden from them.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Working spinner | `loader-circle` in a 16 pt slot, `animate-spin` | Held still: the same icon, not turning |
| A thread starts or stops working | The 16 pt icon slot swaps at once; no layout shift | Identical |
| Progress appears or changes | Text mounts or its digits swap at once on the next `board.view` read; `tabular-nums` keeps the width | Identical |
| Drag / swipe / throw | None | N/A |

## 28. Message reactions (#2751)

Written with the code (`conversation/Reactions.tsx`, `Transcript.tsx`, `store.ts`). The owner reacts to an input of
theirs or a Bot reply with an emoji. Reactions are K8 facts (`set_reaction`): the Bot reads them in its next Turn of the
thread, and no reaction starts a Turn. Only the owner reacts; the Host maps the row's key to K8's message, the renderer
never builds one. A message K8 no longer holds (`reactable` false, the same rule as Forward) has no reaction controls,
and no pills: K8 drops a message's reactions with its Turn.

- **React button**: a `sm` `Button` (`size="icon"`) (`☺`, "React") before Forward: before the bubble on an input, under the text on
  a reply. It opens a `Popover` (top, start) holding a toolbar of the five reactions, 👍 ❤️ ⚠️ 🎉 👀, as 36 pt cells
  (one the owner has is `secondary` and `selected`). Choosing one closes the popover. One popover at a time;
  its state lives in the store, as recycled `List` cells lose theirs.
- **No full picker yet.** NSH's `EmojiPicker` ships in the release runners, which link the parts the app imports, but
  `nsh test`'s headless runner is built without the `emoji-picker` part, so any import of it fails every NSH test of the
  app. "Add Reaction…" with the picker comes once NSH's test runner links it.
- **Context menu**: a secondary click on the bubble or the reply, a held finger, Shift+F10 or the Menu key, or a screen
  reader's "show menu" opens NSH's `ContextMenu`: the five reactions as checkable rows ("👍 Thumbs up", checked while
  the owner has it). Selectable reply text keeps its own text menu where the pointer is on the text; the React button is
  always there.
- **Pills**: under the message (trailing for an input, leading for a reply) one `h-6` `secondary` Badge pill per
  reaction, in K8's order, the emoji alone; its label reads "Remove reaction Thumbs up" and a press takes it away.
- **Toggle**: choosing a reaction the owner has takes it away; K8's command is an idempotent toggle, so a retry adds or
  removes nothing twice. A refusal (a closed thread, too many reactions, a message K8 no longer holds) shows once above
  the transcript as `role="alert"`, in the words of its K8 code, as Forward's does.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| React popover opens / closes | `Popover` `motion.popup` from `popupStarting` (`opacity-0 scale-95`), as §12's overlays; counts as an overlay for Escape (§16) | `motion-reduce:transition-none`: appears at once |
| Context menu opens / closes | `ContextMenu` with `DropdownMenu`'s popup classes (§24's Forward menu); counts as an overlay for Escape | `motion-reduce:transition-none` |
| Reaction cell hover / press | `motion.color`, `active:scale-[0.95]` | `motion-reduce:active:scale-100` |
| A pill appears or leaves | Mounts or unmounts at once on the next `board.view` read; the row grows or shrinks by one pill row | Identical |
| Drag / swipe / throw | None | N/A |

## 29. Artifact carousel and Library (#2733)

Written with the code (`threads/Artifacts.tsx`, `shell/Inspector.tsx`, `store.ts`; Host `threads/artifacts.ts`). An
artifact is a widget (`w<n>`), a report (`r<n>`) or a web page (`g<n>`, §40) of a thread; each belongs to the thread of the Turn that made it
(#2732). One order, owned by the Host, serves the transcript, the carousel and the Library: a Turn's artifacts sit after
its anchor entry, its widgets by id, then its report; newest first is the reverse.

- **Carousel** (right panel › Threads, above New Thread): header "Artifacts · n" (level 3), then one row of tiles that
  scrolls sideways, newest first, folded ones included. `board.view`'s `thread.artifacts` lists their keys; the items
  are the thread's own (`thread.items`), so the renderer never filters the transcript. Not drawn while the thread has
  none.
- **Tile**: a pressable `Card` of fixed size (`w-32`, `h-20`): the kind glyph (`◫` widget, `≣` report), the title
  on up to two lines (the card's title: `frameOf` for a widget, the envelope's for a report) and the kind (the
  component's name, or Report). Its accessible label reads "Open <kind>: <title>". A report the Host placed without an
  envelope (ADR-056 D5) is disabled, as its card's Open report is.
- **Opening**: a tile opens the detail panel (§12, §22) in its own document tab (§23), on the tab its card's Expand or Open report
  would (the right panel shows only at `1100` pt and wider, §16). A folded artifact shows the earlier rows first, so the transcript keeps
  the panel's item. Closing the panel gives the focus back to the tile that opened it (the tab that holds it mounts it
  again and the tile claims the focus once, as §12's inspector tabs do).
- **Library** (right panel › Library, owner 2026-12-06, as the Grok app's Library): a search `Input`, then
  All / Reports / Widgets chips (`xs` `Button`s, `rounded-full`, the chosen one `default` and selected, the rest
  `secondary`), then the artifacts. `bot.library` answers them by thread, the thread with the newest artifact first,
  each thread's newest first; it is read only while that tab shows, and again on each Host state hint. Each thread
  is a muted level-4 header (its title; `main` reads "Main") over one `Card` of rows: the kind glyph, the title
  (truncated) and the kind; the row hovers `bg-accent` and takes the focus back when its panel closes, as a tile does.
  The search matches the title, the kind or the thread's name. A row of the shown thread opens at once; one of another
  thread opens that thread, then its panel once that thread's `board.view` read lands. Empty: one muted line; nothing
  matching: one muted line. A failed read shows its words and Retry.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Tile hover / press | `Card` `hover:bg-accent`, `motion.color`, `active:opacity-80` | `motion-reduce:transition-none` |
| An artifact appears, changes rev or leaves | Tiles re-render keyed by item key on the next `board.view` / `bot.library` read; a new one enters at the start at once | Identical |
| Carousel scroll | `Scroll horizontal`; platform scrolling | Identical |
| Tile opens the detail panel | §12's instant mount in its document tab | As §12 |
| Library tile of another thread | The centre swaps to that thread when its read lands (§23), then the panel mounts | Identical |
| Drag / swipe / throw | None | N/A |

## 30. The inbox on the overview and the task references (owner 2026-12-11, 2026-12-12)

Written with the code (`threads/Inbox.tsx`, `threads/snooze.ts`, `threads/ThreadCard.tsx`, `BoardScreen.tsx`; Host
`threads/project.ts`, `conversation/view.ts`). Design boards m1 and m2 in `/mnt/project-files/mira-borrow/`. The owner
answers what the Bots ask without opening each thread, and sees at once what the main Bot handed out.

- **Inbox data.** `board.view`'s thread summaries carry what each ask needs: a question's id, its text and, for a
  single-choice question, the options and the Bot's recommended one (`reason.choice`); a card's id, its summary and
  whether it can be undone (`reason.undoability`); and each pending tool approval of the thread's running work
  (`approvals`: task, approval, summary, undoability). The renderer builds one entry per ask, keyed by the ask itself
  (`q<question>`, `c<card>`, `a<task>:<approval>`), or `t<thread>` for a thread that needs the owner for another reason
  (blocked, failed, out of quota). A working thread with no pending approval that has written no row for 30 minutes
  is one more entry, keyed by its last row's time (`s<thread>:<at>`), so a thread that stalls again comes back: "No
  news for 40 min. It may be stuck." (hours from two hours on) with **Take a look**.
- **For you** (overview, after the greeting; only while any thread needs the owner or has a result): a small muted
  level-3 header and two chips, **To handle · n** and **FYI · n** (`TabsList variant="chips"`); To handle shows first while it has any.
- **To handle**: one `Card` per entry, at most 8, then "and N more" (the right panel lists the rest). The tab's count
  and N also hold the needs-you threads the Host counted but left out of its capped group (`total` minus the threads
  sent, #3031), so a busy day never reads short:
  - its first line: the Bot's avatar, "Bot · thread" (a link that opens the thread in the right panel, §23) and how
    long ago; a `destructive` Badge **Can't be undone · decide yourself** on a card that cannot be undone;
  - the ask in words (the question, the card's summary, the approval's summary, or the reason);
  - its actions: a single-choice question's options as `sm` buttons, the recommended one `default` with
    "(recommended)", the rest `outline`; a free-text question an `Input` and **Answer**; a card **Look first**
    (opens the thread), **Confirm** and **Decline** (§26's words); an approval the conversation's Allow and Don't allow; any other ask **Take a look**.
    A pending action disables the entry's buttons; a refusal shows under it as `role="alert"`;
  - a `⋯` menu: **Remind me in an hour**, **Remind me at 6 PM** (only while more than an hour away), **Remind me
    tomorrow at 9 AM**, then **Open this thread**. A snoozed entry leaves the list until then (kept in NSH `Storage`, so
    it survives a restart) and the list ends with one muted line "n more you put off until later · Show now".
- **Handle as suggested**: above the list while any entry has a suggestion, a muted `Card`: a `Checkbox` ("Tick every
  suggestion"), "n ticked, each done the way the Bot suggests", one line on what stays out, and **Handle n as
  suggested**. An entry has a suggestion only when it is safe to do
  without reading further: a single-choice question with a recommended option (answers it) or a card the Host knows it
  can undo (confirms it). Cards that cannot be undone and every tool approval (the Host cannot tell what a tool changes)
  never join the batch. Every eligible entry starts ticked; each has its own `Checkbox` before its first line. The batch
  runs the ticked ones in turn and stops at the first refusal, shown as `role="alert"`; the done ones leave the list on
  the next `board.view` read.
- **FYI**: threads ready for review, one row each (the Bot's avatar, "Bot finished: thread", or "Bot replied to you"
  for `main`, and how long ago) with **Open**, which opens the thread and so marks it viewed (§24); **Mark all as
  read** marks each one viewed.
  Empty: one muted line.
- **Task references** (`ThreadRefs`, owner 2026-12-12, Claude Projects style; replaces the "Handed out n tasks" card):
  the threads one Turn of a conversation opened hang under that Turn's reply (the Host places
  the `{kind: "threads"}` row after the reply; a thread with no Turn is a group of one). One line each, `pl-5`, hung by
  a hairline `border` elbow (a stem past every line but the last, which ends in a rounded corner): the task's title,
  its status glyph (§27's spinner while working), the status in words while it needs the owner (`status-attention`)
  or is done (`status-review`), and the todo progress (§27). A line opens its task. Statuses change in place.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Tab chip switch | `TabsList variant="chips"`, `motion.color` | `motion-reduce:transition-none` |
| An entry answered, allowed, snoozed or batched | It leaves on the next `board.view` read or at once (snooze); the list closes up without animation | Identical |
| A snoozed entry comes back | It re-enters at its place in the list when its time comes (one timer for the soonest) | Identical |
| Entry and task reference hover / press | `Card` / reference `hover:bg-accent`, `motion.color`, `active:opacity-80` | `motion-reduce:transition-none` |
| `⋯` menu opens / closes | `DropdownMenu` popup (§24); counts as an overlay for Escape | `motion-reduce:transition-none` |
| Task reference status change | Icon and words swap in place; fixed line height | Identical; status never relies on colour alone |
| Drag / swipe / throw | None | N/A |

## 31. Starter tasks in an empty chat, and a Bot's job line (owner 2026-12-11)

Written with the code (`conversation/Starters.tsx`, `Composer.tsx`, `messageActions.ts`, `BotSettingsPane.tsx`,
`ProfileEditor.tsx`; `brand.config.ts`). Design board m4 in `/mnt/project-files/mira-borrow/`.

- **Starter tasks.** Under the empty chat's line, a muted level-3 "Try handing me one of these"
  with a `ghost` `xs` **More ideas** (`refresh-cw`) at its right, then three tasks, one `outline` button each (full
  width, `sparkles` in `primary`, the task as plain text, wrapping). The tasks are the Bot's role preset's `starters`
  (brand copy, one plain sentence each, six per preset); a Bot made without a preset, or from one the brand no longer
  lists, gets the general six (`starters.generic.*`). More ideas shows the next three, wrapping round. A press puts the
  task in that thread's composer, replacing its draft, and gives the field the focus; nothing is sent until the owner
  sends it. They show in any empty thread and leave with the first message.
- **Reminders** (Bot settings › Profile, after Autonomy): a field "Reminders" holding one row, **Daily brief** with a
  muted line ("Each morning: what got done and what needs your call") and an `outline` `sm` **Set it up**, which puts a
  plain request for a 9 AM brief in the Bot's `main` composer, as a starter does; the Bot makes the routine (§23's
  Routines list shows it). Under it one `FieldDescription` names what is always on: the inbox's may-be-stuck entry
  (§30) and the brand instruction that has a Bot offer once to schedule a task asked for a second time.
- **Job** (职责, was Role): the field keeps its one-line placeholder and gains one `FieldDescription` under it, "Other
  Bots, and your main Bot, read this line to decide what to hand to it." (the roster K8 gives each Bot carries it).

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Starter hover / press | `Button` `outline`, `motion.color`, `active:scale-[0.98]` | `motion-reduce:active:scale-100` |
| More ideas | The three buttons re-render keyed by their text at once | Identical |
| A starter fills the composer | Text swaps at once; the field takes the focus ring | Identical |
| Drag / swipe / throw | None | N/A |

## 32. Notifications, quiet hours and the menu-bar count (owner 2026-12-11, ADR-0069)

Written with the code (`desktop.ts`, `notifyPrefs.ts`, `threads/notices.ts`, `settings/NotificationSetting.tsx`). Design
board m3 in `/mnt/project-files/mira-borrow/`.

- **System notifications.** Each new ask of §30's To handle (a question, a card, a step approval, another reason, a
  thread that may be stuck) shows one notification while none of the app's windows is in front: the title is "Bot ·
  thread", the body a fixed phrase for its kind ("Has a question for you", "Wants you to confirm a step", "Wants your OK
  to go on", "Needs you", "No news for a while; it may be stuck"), never what the Bot wrote. Asks already waiting when
  the app starts, and snoozed ones, stay quiet. Pressing a notification brings the window forward on that thread.
  NSH's notifications carry no buttons, so nothing is decided from the notification itself.
- **Urgent now, the rest twice a day (ADR-0069 D6, #3049).** Only an ask that holds up two threads or more (the thread
  and the threads waiting behind it) or that expires notifies at once. Every other new ask waits for the digest at
  9:00 and 18:00 local time: one notification titled with the app's name, "n things are waiting for you", counting
  what is still unanswered then; pressing it opens the overview's inbox. Same switch, quiet hours and window rule.
- **Settings › General › Notifications**: a `Switch` row "Notify me when something needs me" (on by default) whose
  description says what a notification contains; a `Switch` row "Quiet hours" (off by default; disabled while
  notifications are off), and while on, a "From [22:00] to [8:00]" row of two hour `Select`s. Kept on the device.
- **Menu bar** (macOS): while anything waits, the tray icon has a title beside it, "2 need you"; a click on the icon
  then opens the window on Summaries. The tray menu gains the line "2 things need you" above the approvals line.
  Windows and Linux panels show the icon alone (NSH draws no title there) and the same menu line.
- **Not yet**: a popover at the menu-bar icon listing the asks (NSH's "window at the icon") needs the `windows`
  capability (ADR-052 D2); it waits for a check on a signed macOS build.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Quiet hours row appears / leaves | Mounts at once under its switch | Identical |
| Menu-bar title appears, changes or leaves | `Tray.set` on the next `board.view` read | Identical |
| Drag / swipe / throw | None | N/A |

## 33. Bring in another app's setup — cc-switch and Magpie (ADR-0071)

Settings › AI accounts, in the group under the AI rows, after "Add other models with an API key" (owner 2026-12-11, after Mira's "Other ways"). Two plain rows, no cards, like every Settings row:

- **Import from cc-switch** · "Bring over the providers and keys you set up in cc-switch, once" · `Import`. The dialog lists every Claude Code and Codex provider cc-switch holds: a checkbox, the name, then `host · model`. Providers that can come in start picked. The rest stay listed, unchecked and disabled, with the reason after the model: "Uses the AI's own sign-in, nothing to import", "No key saved in cc-switch", "Doesn't say which model; add it by hand with an API key", "Already added". The key never shows; the dialog says it goes straight into the system password storage.
- **Magpie** · its state as the row's line: "Running on this computer · 12 models", "Magpie isn't running. Open it, then come back.", or, when it is not installed, what Magpie is. `Connect` shows only while it runs. Its dialog lists the gateway's chat models, none picked: Magpie can serve dozens, so the owner picks.
- Both dialogs end with "This copies the setup once. Changes you make later in cc-switch don't carry over." and `Cancel` / `Add n`. After Add, the dialog closes and the row group says how many came in; the AI list below reloads.
- The first import becomes the default AI only when no default exists yet.
- There is no "Follow cc-switch" switch and no "Copy to another device" (ADR-0071 D1).

## 34. First run picks, quota side by side, idle install (owner 2026-12-11, after Mira)

- **Working without asking (#3557).** An owner who never answered is asked once at start, in the dialog of Settings › What Bots can do with Not now in place of Cancel. Not now, Escape and the close button store off. It waits for the Bots window: never over the Host state screen, onboarding, a quit or an update that installs. A new owner gets it at the next start, not right after onboarding.
- **First run.** "Choose where your Bots run" lists each AI found on this computer as a checkbox row: name, version or what to do, status badge. Every ready AI starts ticked. One ticked AI carries the `Default` badge; the others offer a quiet `Make default`. Unticking the default hands it to the next ticked AI. Continue names the default ("Continue with Codex"); an unticked AI is switched off for the Bots (its models' overlays `enabled: false`) before the Bots save. Under a rule, "Other ways to start" holds two ghost rows that leave first run for Settings › AI accounts without creating Bots: "Pi with your own key" and "Bring over a setup from cc-switch or Magpie" (§33).
- **AI accounts quota.** An AI's windows sit side by side in its row, 5-hour beside weekly, more wrapping below. Each tile: the window's name with the share used on the right (warning colour from 80%), a thin bar, then when it resets.
- **Updates.** With Update automatically on, a downloaded update installs by itself once the app has stayed out of the front for 10 minutes with no task running (ADR-0072); any return or task restarts the wait. The switch's line and the sidebar's ready notice say so in plain words. With the switch off, only `Restart and update` installs.

## 35. Web pages in the right panel (ADR-0073, owner 2026-12-11)

Mocks (light/dark): working, taking over for a sign-in, first import — project files `in-app-browser/`.

- **Tabs.** Each web page is a top-level tab in the right panel's bar, after the fixed Threads and Library icons: the opener's Bot avatar and the page title, then `+`. There is no separate "Browser" tab and no second tab row. `×` shows only on the selected tab (and on hover). Width tiers, narrowing in order as tabs are added: selected ≤ 160 pt and others ≤ 120 pt (about 7 Chinese characters) → others 80 pt (about 4) → others avatar only, the selected one keeps avatar, at least 4 characters and `×` → the oldest move into a `»` menu. Titles cut with "…"; the full title is the hover tip and the `»` menu row. Threads, Library and `+` never compress. With the browser-use switch off, page tabs and `+` are hidden.
- **Address row.** Back, forward, reload, the address (host in the foreground colour, path muted, lock for https), `Open in default browser`, `⋯`. Not "Open in Chrome": the system opens the default browser.
- **Page area.** The NSH WebView showing the Host's viewer page; the page keeps its own colours in dark mode. Where the Bot is about to click, a 2 px accent ring with a soft halo and a one-line accent label ("<thread> · clicks "View all"") are drawn by the viewer, never into the page.
- **Status strip** (52 pt, bottom, card colour). Bot working: avatar, "「<thread>」 is working on this page", second line "It stops as soon as you use the mouse or keyboard", ghost `Pause`, outline `Let me do it`. You in control: warning-tinted strip, hand icon, "You're in control · 「<thread>」 is paused", "Hand it back when you're signed in", primary `Hand back to Bot`. When a thread needs the person (sign-in, code, payment), the chat gets a "needs you" card with the key icon and an accent border.
- **First import card** (centred on a new tab). Serif title "Stay signed in to the sites you use", one line on what it does and that it stays on this computer. Source segmented control (Chrome / Edge / Firefox; Windows shows Firefox only). A search field under it filters by site name or domain and shows the total. "Take care · not imported by default": mail, banks, sign-in providers, each with a warning-tinted tag, unchecked. "Other sites" with `Select none`, checked. "n more sites ›". Key icon line: "Your Mac will ask once; choose Allow." Buttons `Not now` / `Import n sites`.
- **Page artifacts** open as a page tab labelled "Page · without your sign-ins"; the card's second button stays `Open in default browser`.
- **Built** (#3054, `src/features/browser/`): page tabs are the last closable tabs of the strip (§23), with the opener
  Bot's avatar (a globe for a page the person opened) and `+` after the strip. `browser.view` is read while the Bots
  page shows, on each Host state hint and every second while a page shows. The address field shows host and path;
  pressed, it becomes an input (a bare host gets `https://`, words become a search). `Open in default browser` goes
  through `links.ts` `openShownPageInDefaultBrowser`: any `https:` page, because the person sees the address and the
  page before pressing; links the model wrote still pass the `brand.externalOrigins` gate. A chat link opens in the
  panel while pages can show there; Cmd-click (Ctrl elsewhere) takes the `links.ts` gate. The import card (also under
  Settings › What Bots can do › Going online › Sign-ins from your browser, beside Clear browser data, which asks once)
  shows the first 8 other sites, then "n more sites ›". `nsh.json` grants `webview: { hosts: [], runtimeOrigin: true }`
  and nothing else of `webview`; `verifyCapabilitiesAgainstGolden` refuses a host, `input` or `media`.

## 36. Notification when a task is done, sound and keep reminding (owner 2026-12-11, after Mira)

Settings › General › Notifications, under "Notify me when something needs me": three switch rows, all disabled while notifications are off.

- **Also notify me when a task is done** (off, 2027-01-01): each thread that becomes ready for review or resolved while none of the app's windows is in front shows one notification, "Bot · thread" and "Done"; pressing it opens the thread. Quiet hours hold it. The phone's "also when a task is done" is a separate choice (§41).
- **Play a sound** (on): the system's notification sound; off sends the notification silently. The app ships no sound of its own.
- **Keep reminding me until I'm back** (off): a new ask also asks for the window's attention until the owner opens the app. Its line names what happens on this computer: "The Dock icon keeps bouncing…" on macOS, "The taskbar button keeps flashing…" elsewhere. Quiet hours and the window being in front hold it like a notification (ADR-0069 D5).

## 37. Voice input in the message box (owner 2026-12-11, ADR-0074)

- **Mic.** A ghost icon button (`mic`, tooltip "Voice input") between the model chip and Send, shown only where the computer recognizes speech (`Speech.available()`): macOS, and Windows with a dictation language and a microphone. It uses the system's own recognizer (Apple's dictation engine, Windows speech recognition) in the system's language; there is no language picker.
- **Listening.** One press starts; there is no press-and-hold. The toolbar row becomes: a pulsing destructive dot, "Listening", the time `m:ss`, then `Cancel` (outline, ✕) and `Done` (default, ✓). Send is hidden meanwhile. Under the box: "What you say appears in the box. Press Done, check it, then send." with `Esc` Cancel. What is recognized goes into the field as it comes, after the text that was there (a space only after Latin text). The field cannot colour words still being recognized, so the text shows in one colour.
- **Never sends.** Done or Return ends listening and leaves the text to check; Cancel or Escape puts the draft back as it was; typing ends listening and keeps the field as it shows.
- **Problems.** A warning `Alert` under the box says why in one sentence: permission off (macOS: allow microphone and speech recognition in Privacy & Security; Windows: online speech recognition or the microphone is off) with `Open System Settings` / `Open Settings` (`shell.openVoiceSettings`), didn't catch that, no microphone, can't reach recognition, language not supported, not working right now. ✕ dismisses it; the next session clears it.

## 38. Channels: boards of topics (ADR-0080, #3048)

A channel looks like a chat channel to the owner and works like a BBS: no members, no host, no one talks over another. It
replaces the Rooms group chat (archived at tag `archive/rooms`).

- **Sidebar**: the **Channels** header with `+` (New Channel: name and announcement only) under the Bot list; a row shows
  `#`, the name, "n topics", and the unread dot while a Bot replied in a topic the owner has not opened.
- **Channel page** (centre): header `#` name and `…` (Edit Channel, Archive Channel); no rule line, the composer's
  recipient chip already shows where a post goes. Then the announcement, the new-topic composer, and the topic list. Topics that need
  the owner lead, then pinned ones, then the latest; archived topics fold under "n archived topics". `#tag` chips above
  the list filter it; tags come from the owner's posts.
- **Topic row**: title (semibold while unread), time, the latest reply's first sentence as "Bot: …" (the topic's
  current conclusion), the Bots on it, the status glyph and words (§23's thread statuses: the most pressing of the
  Bots' `main` and the threads they opened for it), a reply-count icon and number, tags. One control; its label says
  title, status, replies and "new replies".
- **Topic page**: ‹ Back to the channel, the title, `…` (Pin / Unpin, Archive Topic: closes the threads working it).
  **Who's on it** (a bordered box, no heading) lists each called Bot with its status and the threads its `main` opened
  for the topic; a thread chip opens that thread in the right panel (the every-Bot panel, as over the overview) and the topic
  stays, so a question or a card is answered beside the topic. Then the **timeline** (owner 2026-12-11 picked it over forum rows, after GitHub's timeline and
  Slack-style grouping): everyone sits on the left, no boxes, no bubbles, no zebra. Each **speaker run** (one speaker's
  consecutive items, cut after a 10-minute pause) hangs its avatar on a rail that runs down the page, with the name and
  time once at its start; space between runs and the rail say where a speaker changes. The owner's runs show "You" with
  an avatar in the user bubble's clay tint (`bubble-user`), the one place colour marks a speaker. Under each owner post, `›` and the avatars and names it
  went to; a Bot's call is a reply icon with the called Bots' avatars and names (label "Writer called Reader"). The reply composer sits at the foot.
- **Composer**: placeholder "New post…" / "Reply to this topic…". The chip shows who gets the post as avatars and
  names: the Bots it names with `@`, or else the Bots on the topic, or else the Main Bot (the oldest unarchived Bot);
  its label says it in words. The `@` button lists every Bot. Return sends, Shift-Return adds a line (no hint line);
  the action id is kept until the send succeeds.
- **Text**: the page explains itself through layout, shade and avatars (owner 2026-12-11, 不言自明); words that only
  restate what the layout shows go to accessibility labels.
- **Bots**: a post goes to the called Bot's `main`, which only splits and dispatches: the work runs in its threads.
  A Bot reads a topic only when called, and its `main` Turn for a topic sees only that topic's history. A Bot calls
  another by writing `@Name` in its reply, at most twice per owner post.
- **Attention**: no notification for a reply; only "needs you" items notify (§32). Unread dots and the status-first
  order carry the rest.
- **Follow-ups (#3049)**: the topic header carries a gauge: with a budget it shows "spent / limit" in tokens (warning
  colour from 80 %), and its menu picks 100K / 500K / 1M / 5M or No budget; a topic row repeats the gauge. Under
  *Who's on it*, **n decisions** (open) lists what was decided here: the kind's icon, the question muted, the answer,
  a clock when the question expired into its default, a shield when a standing rule approved it. Opening a topic with
  news since the last look draws a clay line (`status-unread`) with "New" above the first unseen run. The Host's own asks sit in the
  run before them like a call: a sparkle ("asked Writer to sum up") or a badge-check ("asked Reader to check"). A
  worker or thread chip working with no new row for 30 minutes gets a warning clock with the quiet time. Under the
  new-topic composer, up to three look-alike topics show as chips (archived ones with the archive icon) that open them.
- **Decision cards (ADR-0082)**: a choice shows a lock and "Can't undo" (warning) or a history icon and "Can undo";
  one that expires shows a clock with the time left, and its default option carries the clock too. Answered on
  expiry: a clock before "Answered: …". A question that can't be undone is marked like such a card in §30 and stays
  out of "handle as suggested".
- **Standing rules (ADR-0084)**: a confirmation card adds **Always confirm** beside Confirm (not for a new Bot or a
  rule proposal), and a step approval adds **Always allow**. A Bot's rule proposal is a card with a shield, the action
  and the Bot's reason. Settings › What Bots can do › **Always approved** lists each rule (action, the Bot or "Every
  Bot") with a remove button; it shows only once a rule exists.

## 39. Save to Google Drive (ADR-0075, owner 2026-12-11)

Mocks (light/dark): project files `google-drive-connector/`.

- **Settings › Connections.** One flat row under the Cloudflare one: the Drive mark in a 40 pt tile and "Google Drive"; once connected, the account email under it. Not connected: ghost `Sign in with phone` and primary `Connect` (`Sign in again` when the sign-in expired). Signing in: a card with a spinner and `Cancel` (browser), or Google's code with a QR code, `Open link` and `Cancel` (phone). Connected: a success badge and `⋯` (open folder, use another account, disconnect). No description lines.
- **Report view.** Saving to Drive is one entry of the report's 存到… menu (§41).
- **Marks.** A saved report's card shows cloud-check + "In Google Drive" at the left of its footer (the card keeps its height); its Library row shows the cloud-check icon before the kind.
- **Per Bot** (owner 2026-12-11). Bot settings › Tools: the Drive mark, "Google Drive" and a switch, no description. On: every report the Bot makes is saved to Drive as a PDF by itself, and saved again into the same file when it changes. Off: the owner saves from the report view.

## 40. Web page artifacts (owner 2026-12-11, ADR-0070)

Written with the code (`conversation/pages/PageCard.tsx`, `conversation/pages/model.ts`, `threads/Artifacts.tsx`,
`store.ts`). A web page (`g<n>`) is a page or small app the Bot wrote. The app never draws it: every version opens in
the default browser, where it runs in a sandbox, and the app shows only its title, version and age.

- **Card** (transcript, after its Turn's widgets and report): a `Card` `sm` of fixed height: the `globe` glyph and the
  title (level 2, truncated); "Web page · Version 3 · 1h"; one notice line, "Made by AI. Its data is not checked."
  (muted), or why the last open or save failed (destructive, polite live region) until the next try; a `Separator`,
  then Versions (`ghost` `Button` with `history`, opening a `DropdownMenu` of every version, newest first, each with
  its note and age, pressing one opens that version), Save as file… (`ghost`; the native save dialog) and Open in
  default browser (`secondary` with `external-link`).
- **Carousel and Library** (§29): a page is an artifact like the others, with the `globe` glyph and the kind "Web page ·
  Version n". The Library gains a fourth chip, Pages. Pressing a page's tile or row opens its newest version in the
  browser at once; it never opens the detail panel and leaves no document tab. A failed open shows its reason in place
  of the row's kind.
- **Words**: "Web page" / 网页 / 網頁 everywhere, never "artifact" or "HTML". The open button names where the page
  opens: "Open in default browser" / 用默认浏览器打开 (the system's default, which may not be Chrome), never a bare "in
  browser", because the right panel will gain its own browser tab (§35, ADR-0073). When that tab can show
  pages, the card's primary action becomes Open (in the panel) and Open in default browser stays as the second action.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| Open / Save pressed | The browser or the save dialog takes over; the card does not change | Identical |
| A failure notice appears or clears | Text swaps in the fixed notice line | Identical |
| Versions menu opens | Kit `DropdownMenu` popup motion | `motion-reduce:transition-none` |
| A new version arrives | The card re-renders on the next `board.view` read | Identical |
| Drag / swipe / throw | None | N/A |

## 41. Microsoft 365, Notion, 飞书 and 钉钉 in Settings › Connections (#3062, owner 2026-12-11)

Mocks (light/dark): project files `more-connectors/`. Each is one flat row like Google Drive's (§39): its mark in a 40 pt
tile, its name, and once connected a success badge and `⋯`. No description lines.

- **Microsoft 365** (ADR-0078, shown only when the build ships a Microsoft client). Same row as Google Drive, from the
  one shared OAuth row (`OAuthConnector.tsx`). Connected, the line under the name is the account and the services it
  holds (`ann@outlook.com · OneDrive · Outlook`). `⋯`: open the OneDrive folder, Add Outlook (only while Outlook is
  not granted), use another account, disconnect.
- **Notion** (ADR-0076). Only `Connect`: Notion's sign-in returns to this computer, so there is no phone sign-in.
  Signing in: a card with a spinner, `Open link` and `Cancel`. `⋯`: disconnect.
- **飞书 / 钉钉** (ADR-0077). `Connect` installs the vendor CLI if needed (a card with a spinner and `Cancel`), then shows
  the vendor's page as a QR code with its code, `Open link` and `Cancel`; the page also opens in the browser. 飞书
  titles its two steps "Step 1 of 2: create the app" / "Step 2 of 2: allow access". A company that has not turned on
  CLI access: a warning badge "Waiting for your admin" and `Retry`. `⋯`: disconnect.
- **Marks.** One picture per connector (`ConnectorMark.tsx`), the same in Settings, in Bot settings › Tools and in the
  存到… menu (bare, at icon size).
- **存到… in a report's view** (`reports/SaveMenu.tsx`). One `ghost` icon button (`cloud-upload`) in the header row after
  Print or Export CSV, shown only while a service is connected. Its menu lists each connected service: its mark and
  its name. The Report tab offers Google Drive and OneDrive (a PDF), Notion (a page), 飞书 and 钉钉 (a document from the
  report's Markdown); the Data tab offers Google Drive (a Google Sheet) and OneDrive (a spreadsheet). A service that
  holds this rev shows a `check` at the row's end, and a press opens the copy there; otherwise a press saves, into the
  same file, page or document when an older rev is there. Every service's check comes from the rev the Host keeps, so
  a copy a Bot's switch saved by itself shows its check too. A failure shows under the header row's end, naming the
  service.
- **Per Bot** (ADR-0087). Bot settings › Tools holds a switch per connected service (OneDrive, Notion, 飞书, 钉钉,
  Outlook), the same row as Google Drive's (§39). On: every report the Bot makes is saved there by itself, again when
  it changes; Outlook lets the Bot write drafts and read the calendar. Off: the owner saves from the report view.
  Notion's root page is named in the app's language at sign-in ("作品" or "Artifacts").
- **Phone push** (ADR-0069 D7). Settings › General › Notifications, under quiet hours: "Also send to my phone" (a
  switch), then one radio row per service (its mark in a 32 pt tile and its name; a service not connected is dimmed with
  an outline `Connect` that opens Settings › Connections), then "Also when a task is done" (a switch). The switch is off
  and disabled while no service is connected. No description lines. WeChat (trial) is the last row and signs in right
  there: `Connect` shows a card under the row with the QR code, "Scan with WeChat" (then "Confirm on your phone") and
  `Cancel`. Signed in, the row shows a secondary "Trial" badge, a warning badge "Send it a message in WeChat" until the
  owner's first message arrives, and `⋯` › Disconnect; only then can it be picked.

## 42. The conversation in the Claude Projects style (owner 2026-12-12)

Design boards: [`docs/researches/2026-12-12-main-chat-claude-style/`](../../../docs/researches/2026-12-12-main-chat-claude-style/index.html)
(desktop and phone, light and dark; the phone boards are the spec for the phone app of ADR-0079). The main chat only
hands out work and reports on it; each task is one light reference the owner presses to open it.

- **Word.** A thread is a **task** (任务 / 任務) everywhere the owner reads it; `main` is the **main conversation**
  (主对话 / 主對話). The brand instruction asks the Bot to say "task" and to name each task by its exact title.
- **Bubbles.** The owner's message on the clay-tinted `bubble-user`, at the trailing edge; the Bot's reply in a `muted`
  `Bubble tone="bot"` at the leading edge (`max-w-[88%]`), in the UI sans at the reading size (§4). Who speaks reads
  from the colour alone.
- **Handed out.** §30's task references under the reply.
- **Reports.** A `thread_report` request is one muted label hung over the Bot's answer by a hairline elbow: the task's
  title for one report, "N tasks" for several. A press opens what each task said (title, status, its words and
  **Open task**), as before. Other requests between threads keep §24's folded line.
- **Task names in a reply.** Every title of a task the conversation handed out or heard from becomes a link
  (`taskLinks.ts`, `byok-task:` URLs) where it appears in the reply's plain text (never inside code or a link the Bot
  wrote); a press opens that task beside the conversation (§23), Cmd/Ctrl changes nothing.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| A reference or report label hovered / pressed | `hover:bg-accent`, `motion.color`, `active:opacity-80` | `motion-reduce:transition-none` |
| A task's status changes | Glyph and words swap in place; the line keeps its height | Identical; the spinner holds still (§27) |
| A report label opens / closes | Body mounts or unmounts below it, no animation | Identical |
| Drag / swipe / throw | None | N/A |

## 43. One answer, one object (ADR-0090, #3275)

Design canvas: the "一问一物" boards linked from #3275. An answer leaves one object in the conversation: the reply
carries the conclusion, the evidence opens beside it, and only what asks the owner to decide stays a card. The Host
decides per Turn (`src/host/conversation/presentation.ts`); the renderer draws what it says (`isRow` in
`Transcript.tsx`). Nothing about the model's tools or the stored widgets and reports changes.

- **While a Turn runs.** Its data blocks and its report do not show. The working row (§19) adds one polite
  `muted-foreground` line, "N data blocks so far — they show together when the answer is ready", that counts them in
  place. An action card (`choice`, `form`, `confirm_action`) shows at once: it waits for the owner.
- **Once it ended**, after the reply, the tasks it handed out (§30) and before its confirmation cards:
  - a report the model composed is its chip (§22); the blocks it cites show only in the report;
  - blocks the model left out of its report, or the one block of a Turn without a report, are **inline**: the surface
    at its natural height (a domain chart canvas keeps the height its drawing needs via `inlineHeight`; cards, data
    tables and all other components take the height of their content), nothing scrolling inside, no frame, and
    **Expand** at its end;
  - two or more blocks of a Turn without a report are its **brief**: one chip (`layout-dashboard` glyph, the blocks'
    titles joined as its title, "This answer’s data · N blocks" as its facts) that opens them as one page.
- **The brief's page** (the detail route, `itemKey` `b<turnId>`): the header (title and facts, Close in the inspector),
  then each block under its title (`role="header"`, level 4) with **Expand** to that block's own Chart / Data view, at
  its natural height; the page scrolls, no block does. It has no Print, CSV or Drive: those belong to a report.
- **Opens beside the conversation.** A report or brief that lands while the centre's conversation shows opens in the
  right panel's document tab, on a window at least `1100` pt wide, unless the panel shows another thread's document. One
  already there when the conversation mounts does not; a narrower window leaves it to the chip (the `Sheet`).
- **An accepted action card** folds to one line, "✓ Submitted · {title}", with **Expand**; its action key and its
  idempotency are unchanged.
- **Figure chips** (ADR-0090 D5). A Turn without a report whose remaining blocks are one or two single verified figures
  (a quote's last price: the domain adapter's `headline` of the bound snapshot, emitted as `FigureChipSnapshot`)
  answers with one chip per figure under the reply, not a card, drawn by `fin-ui`'s `FigureChip` (`pressable`): `h-9`
  `rounded-lg` `border-border` `bg-card`, then the label (`muted-foreground`), the value and currency
  (`font-semibold`, tabular; currency only for `amount` and `per_share`), the change with its directional mark and
  signed value (`▲ +2.35%` / `▼ −0.42` / `• ±0%`, `text-xs`, in the reader's price convention), and the as-of (`text-xs
  muted-foreground`), with `fin-ui`'s `SourceLine` (`text-xs muted-foreground`, `"Source: {source}"`) underneath when
  the snapshot carries `source`. Screen readers hear `"{label} {value}, up {change}, as of {asOf}. Open its source"`. A
  press opens the block in the right panel. The chip sits under the reply; it does not sit inside the sentence.
- **Update line** (ADR-0090 D6). A Turn that refreshed reports of earlier Turns (its blocks are now their sources) adds
  one `muted-foreground` line per report after its reply, `refresh-cw` glyph and "Updated · {title}", a button that
  opens the report. The report itself changes where it stands.
- **Board** (ADR-0090 D6). The report panel's header has **Pin to board** (`square-kanban`, ghost; `secondary` while
  pinned, then labelled **Unpin from board**). A pinned report is a tab first in the right panel's strip, before
  settings and documents, titled "Board · {title}" with the `square-kanban` glyph and no ✕; at most three per Bot, and
  a fourth says "The board holds 3 reports. Unpin one first." under the button. Pins stay on this device, per Bot; Start
  fresh clears them, and pins whose Bot, thread or report no longer exists are pruned automatically.
- **↗ menu** (ADR-0090 D7). Last in the report panel's header on the Report tab: an `arrow-up-right` ghost icon button,
  labelled "Open or share", opening a menu. **Open in browser** (`globe`) writes the report's read-only page (the print
  page at the reader's filters, without the print dialog) and opens it in the default browser; the line under the
  header says "Opened in your browser. Nothing was uploaded." **Share read-only link** (`link`) and **Continue on
  phone** (`scan`) appear only when the fork's Host offers a share destination. Either opens an alert dialog that says
  what goes where before anything is sent: "This report, about {N} KB, goes to {destination}. The conversation, keys
  and other reports are not uploaded.", with Cancel and **Upload**. Once shared, the dialog shows the link (selectable)
  with Copy link, and for the phone a QR code above it; a failure stays in the dialog as an alert.

| State Change | Tool & Tokens | Reduced Motion Behavior |
| --- | --- | --- |
| A Turn gathers another block | The working row's count line changes in place, announced politely | Identical |
| A Turn ends | Instant: the working row leaves; the reply and the answer's one object mount once, in place | Identical |
| The answer opens beside the conversation | As §12: instant mount in its document tab; no slide | Identical |
| An action card is accepted | Instant: the card unmounts and its one line mounts in the same row | Identical |
| A report is pinned or unpinned | Instant: its board tab mounts first in the strip, or leaves for its document tab | Identical |
| A share is confirmed | Upload shows its spinner; then the dialog's body swaps in place for the link (and QR code) | Identical |
| Chip hover, press and focus | `hover:bg-accent`, `motion.color`, `active:opacity-80`, `focusRing` | `motion-reduce:transition-none` |
| Drag / swipe / throw | None | N/A |

## 44. Fork pages and prepared messages (ADR-0091, #3290, #3291)

- **Fork pages.** A fork's `brand/ui.ts` `pages` are rows under All, above the Bots header, in the same row style as All (Lucide icon + name). A page fills the centre column like a settings page: the title in the serif face, content at most `max-w-3xl`, left edge beside the sidebar. The right panel is hidden on a page; All, a Bot row or a group row is not selected while a page shows. The default brand has no pages.
- **Prepared message.** `thread.prepared` brings the window forward and opens the thread: `main` in the centre, any other thread in the right panel. The text goes below the owner's unsent draft after one blank line; it never replaces it. The caret waits at the end, and nothing is sent until the owner presses Send. A message already sent (`send: true`) only opens the thread.
- **Behind other windows.** When the system keeps the window behind others half a second later, the Dock icon bounces (the taskbar button flashes) and one notification shows the Bot's name and the message; pressing it opens the thread.
