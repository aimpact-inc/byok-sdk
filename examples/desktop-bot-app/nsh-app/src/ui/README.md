# `src/ui` — the app's shadcn/ui kit for NSH

[NSH Design](https://github.com/aimpact-inc/nsh-design) supplies shared TSX controls, Lucide icons and
motion on `nsh/base`. The controls use [shadcn/ui](https://ui.shadcn.com) names and variants.
Screens import the app's `src/ui/index.ts` so they receive the app configuration with every control.
BYOK keeps its neutral and clay palette, registered fonts, serif titles, print styles and QR view here.
The entry selects the app's title class, `rounded-xl` cards and `progress` color. The application continues
to own translations and the component gallery. Its `nsh.json` and `nsh.lock` pin the shared source.

## Layers

| Layer | Where | What it may import | Rule |
| --- | --- | --- | --- |
| Behavior | `nsh/base` (NSH) | — | Focus, keyboard, accessibility, overlays, anchoring. Unstyled. |
| Kit | `src/ui/` | `nsh-design`, `nsh`, `nsh/base`, its own files, `brand/ui.ts`, `i18n.ts` (`appLocale` for Windows CJK) | Every color, radius, size and motion class. No `store` import. |
| App components | `src/components/` | the kit, `nsh`, the app | App-only pieces composed from the kit: `Bubble`, `MarkdownView`, `AiNarrative`, `CopyButton`, `HostStatus`, `WindowTitleBar`, price formatting. |
| Screens | `src/features/`, `App.tsx` | the kit, app components, `nsh` layout (`View`, `Text`, `Scroll`, `List`) | Layout classes only (`flex-*`, `gap-*`, `p-*`, `w-*`) and the semantic text colors. No `nsh/base` control, no hex or palette class, no arbitrary radius or font size (`scripts/nsh.test.mjs` guards the literals). |

The app uses one set of tokens and control recipes across macOS, Windows and Linux. The UI entry
selects the brand fonts. Desktop window behavior lives in `src/desktop.ts`.

## Tokens

`nsh.json` `theme.cssVars` holds palette A, "neutral white + ink, clay accents" (owner 2026-12-07; neutral base 2026-12-11; ink controls, owner 2026-12-21), under shadcn/ui's token names,
light and dark: `background`, `foreground`, `card`, `popover`, `primary`, `secondary`, `muted`, `accent`,
`destructive`, `border`, `input`, `ring`, `chart-1`..`chart-5`, `sidebar*`, each `-foreground` an alias of
`foreground` except the filled `primary` / `destructive` labels. Grays are a neutral ladder pushed to both ends
(owner 2026-12-11: the warm sand base left too little contrast for shade to carry meaning): light `background` `#ffffff`,
`muted` `#f1f1ef`, `accent` `#e8e8e5`, `border` `#e2e2df`; dark `background` `#0e0e0e`, `card` `#1a1a19`, `muted`
`#232322`, `accent` `#2e2e2c`, `border` `#3a3a37`; `primary` is ink (light `#1a1a19` with white
labels, dark `#f4f4f2` with dark labels), and the clay accent is `link` (light `#b5532f`, dark `#d97757`), which `ring`,
`sidebar-ring`, `chart-1`, `status-unread` and `ai-narrative-rule` follow; status colors are Radix grass / amber / red steps chosen
to clear the gates below. `radius` is `0.625rem`, and `tailwind.radius` gives `rounded-sm` / `md` / `lg` / `xl` the
shadcn/ui steps `6` / `8` / `10` / `14` pt. `resolved-tokens.fixture.ts` lists every resolved value.

The app adds only what shadcn/ui has no token for:

| Token | Light | Dark | Used by |
| --- | --- | --- | --- |
| `link` | `#b5532f` | `#d97757` | `Button variant="link"`, `LinkText`, the Back chevron in `ShellSidebar`, the `UpdateReadyNotice` icon, and the tokens that follow the accent |
| `progress` | `#b5532f` | `#d97757` | `Progress` rail (`progress/20`) and run (`progress`), separate from `link` so a light brand accent can stay out of data |
| `success` | `#22712f` | `#71d083` | `Badge` / `Alert` `success`, runtime and Host "running" |
| `warning` | `#975700` | `#ffca16` | `Badge` / `Alert` `warning`, "needs you" |
| `status-review` | `#2a7e3b` | `var(--success)` | thread done / ready for review (`circle-dot`, `circle-check`) |
| `status-attention` | `#ab6400` | `var(--warning)` | thread needs you (`circle-alert`) |
| `status-working` / `status-idle` | `var(--muted-foreground)` | same | working spinner; waiting and idle (`circle-pause`, `circle-dashed`) |
| `status-unread` | `var(--link)` | same | the dot on a result not seen yet, a topic's "New" line |
| `bubble-user` / `-foreground` | `#f8ece6` / `var(--foreground)` | `#2c1f19` / `var(--foreground)` | the user's own message bubble and avatar in a channel topic, clay-tinted so it never reads as the Bot's `muted` bubble (owner 2026-12-12) |
| `ai-narrative` / `-foreground` / `-rule` | `#f6eee6` / `foreground` / `var(--link)` | `#2b221c` / `foreground` / `var(--link)` | model-written report text (ADR-056 D9, `AiNarrative` only) |
| `price-up` / `price-down` | `#008932` / `#d70015` | `#30db5b` / `#ff6961` | price colors (convention-aware) |
| `heat-low` / `heat-high` | `#2257d6` / `#f2b705` | `#6d9eff` / `#f0b90b` | fin-ui heatmap fills (`Heatmap`, funding heatmaps; fin-ui 0.8 and later), fin-ui's `starlight` palette values. No catalog card draws a heatmap yet |

### Fonts

The app bundles its brand-owned fonts under `brand/assets/fonts` (SIL OFL 1.1, licenses beside them); `brand/ui.ts` imports them, which
registers them before the first frame, and `fonts.ts` derives `SERIF` from `brand/ui.ts` (`serif: null` drops serif everywhere and bundles no serif files). Static instances only (NSH draws a variable font at its default weight); the
Chinese serif is subset to the 10,000 most used characters.

| Where | Families | Weights | Used by |
| --- | --- | --- | --- |
| `theme.cssVars.theme["font-sans"]` | Geist | 400, 500, 600 | NSH's default font, before the root's `uiFont` |
| `tailwind.fontFamily.ui-hans` / `ui-hant` (`uiFont(language)`) | Geist, then PingFang SC / TC, Microsoft YaHei UI / JhengHei UI, Noto Sans CJK SC / TC | Geist's; the system's for Chinese | all UI text, fields and plain Markdown: set once on each window's root view, inherited |
| `tailwind.fontFamily.serif` (`font-serif`) | Source Serif 4, Noto Serif SC (思源宋体) | 500, 600 | `SERIF`: display titles (dialogs, sheets, whole-window screens, the first-Bot page); never the conversation (the Bot's replies are the sans `READING`, owner 2026-12-12) |

NSH keeps only the first family of a theme font token, so `font-sans` names Geist alone, and Chinese would take the
OS's fallback, which mixes faces inside one label (a Traditional Chinese Windows takes JhengHei UI, then YaHei UI for
the simplified characters it lacks). A `tailwind.fontFamily` class keeps its whole list, and a view's font passes to
every text inside it (NSH 0.9), so the app root sets `uiFont(appLocale())` once: Geist for Latin, then the first
installed Chinese sans of the app language's script. A character Source Serif 4 lacks comes from Noto Serif SC, then
from the system. This also keeps CJK in fields off Windows' `"Segoe UI"` (ADR-052 D4).

Type follows the Claude app (owner 2026-12-09): title-bar headers (a Bot's or room's name, All) and section heads are
the sans at `text-sm`, `font-medium` / `font-semibold`; serif is for display sizes (`text-lg` and up) and the Bot's
replies only.

A document the app writes for a browser (a report's print document, ADR-056 D18) reads the same light values as CSS
custom properties through `paperTokensCss()` (`paper.ts`), never literals.

A brand overrides values here and nowhere else. `src/ui/theme.test.tsx` holds the resolved values and the WCAG gates:
body text `4.5:1` on every surface, `success` / `warning` / `destructive` text `4.5:1` on `background` and `card` and
on their own `/15` tint, focus ring, AI rule and the `status-*` marks `3:1` as non-text marks.

### Thread status

The Claude app's Projects scheme (owner 2026-12-05), one map in `features/threads/copy.ts` (`STATUS_ICONS`) used by
every thread surface: Needs you `circle-alert` `status-attention`; Working `loader-circle` turning, `status-working`;
Ready for review `circle-dot` `status-review` plus the `status-unread` dot; Waiting `circle-pause` and Idle
`circle-dashed` in `status-idle`; Resolved `circle-check` `status-review`. Status is never color alone: each row's
label says it in words.

## Components

The app re-exports shared controls from `index.ts` alongside its own components.

| shadcn/ui | Kit | Built on | Notes |
| --- | --- | --- | --- |
| Button | `Button`, `buttonVariants()` | `nsh/base` `Button` | variants `default` `destructive` `outline` `secondary` `ghost` `link`; sizes `default` `xs` `sm` `lg` `icon` `icon-xs` `icon-sm` `icon-lg`; `loading` shows a `Spinner` |
| Badge | `Badge` | `View` | + `success`, `warning` (kit extension) |
| Card | `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardAction`, `CardContent`, `CardFooter` | `View` | + `size` `sm` / `xs` and `variant` `muted` / `warning` for dense panels |
| Alert | `Alert`, `AlertTitle`, `AlertDescription` | `View` | + `success`, `warning`; `live` announces it |
| Input, Textarea, Label | `Input`, `Textarea`, `Label` | `nsh/base` `Input` | `invalid` draws the destructive ring |
| Field | `Field`, `FieldLabel`, `FieldDescription`, `FieldError`, `FieldSet`, `FieldLegend`, `FieldGroup`, `FieldContent` | `View` | `FieldError` renders only with text, as `role="alert"` |
| Input Group | `InputGroup`, `InputGroupTextarea`, `InputGroupInput`, `InputGroupAddon`, `InputGroupButton` | `View` + `nsh/base` `Input` | the chat composer (`rounded-2xl`, round Send / Stop); the sidebar search (icon and `Kbd` inside) |
| Select | `Select` | `nsh/base` `Select` | takes `items` (see Deviations) |
| Checkbox, Switch, Radio Group | `Checkbox`, `Switch`, `RadioGroup`, `RadioGroupItem` | `nsh/base` | `RadioGroupItem` takes `label` / `description` and trailing children |
| Tabs | `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | `nsh/base` `Tabs` | `TabsList` variants `default` (segmented), `line`, `chips` (a panel's tab strip, kit extension) |
| Toggle, Toggle Group | `Toggle`, `ToggleGroup` | `nsh/base` `Toggle` | |
| Dropdown Menu, Context Menu | `DropdownMenu`, `DropdownMenuItem`, `…CheckboxItem`, `…Label`, `…Separator`, `…Shortcut`, `…Sub`; `ContextMenu*` | `nsh/base` `Menu`, `ContextMenu` | `ContextMenu` opens on right click, Ctrl-click, Shift+F10 and a held finger |
| Popover, Hover Card, Tooltip | `Popover`, `HoverCard`, `Tooltip` | `nsh/base` | `Tooltip` is inverted (`bg-foreground text-background`) |
| Dialog, Alert Dialog | `Dialog`, `DialogHeader`, `DialogTitle`, `DialogDescription`, `DialogFooter`, `DialogBody`; `showAlertDialog()` | `ModalLayer` (`nsh/base` `Dialog`), `AlertDialog` | the title and description name the dialog for screen readers |
| Sheet | `Sheet`, `SheetHeader`, `SheetTitle`, `SheetDescription`, `SheetContent`, `SheetFooter` | `ModalLayer` (`nsh/base` `Dialog`) | its ✕ takes the focus as it opens |
| Sonner | `Toaster`, `Toast` | `nsh/base` `ToastStack`, `Toast` | the app owns the queue (`App.tsx`); types `info` `success` `warning` `error` |
| Sidebar | `Sidebar`, `SidebarHeader`, `SidebarContent`, `SidebarFooter`, `SidebarGroup`, `SidebarGroupLabel`, `SidebarMenu`, `SidebarMenuButton`, `SidebarMenuBadge`, `SidebarSeparator` | `View` + `Button` | no provider or collapse state: the app's columns are `ResizablePanelGroup` |
| Item | `Item`, `ItemMedia`, `ItemContent`, `ItemTitle`, `ItemDescription`, `ItemActions`, `ItemGroup`, `ItemSeparator`, `ItemHeader` | `View` | pressable when it has `onPress` |
| Empty | `Empty`, `EmptyHeader`, `EmptyMedia`, `EmptyTitle`, `EmptyDescription`, `EmptyContent` | `View` | |
| Collapsible | `Collapsible`, `CollapsibleTrigger` | `nsh/base` `Collapsible` | |
| Progress, Spinner, Skeleton | `Progress`, `Spinner`, `Skeleton` | `nsh/base` `Progress` | + `label` on `Progress` and `Spinner` (kit extension) |
| (none) | `QrCode` (`qr.ts` encodes) | `View` | kit extension: black on white with the quiet zone in both themes; byte mode, level M, up to 213 bytes (a sign-in link) |
| Avatar, Kbd, Separator | `Avatar`, `Kbd`, `Separator` | `nsh/base` `Avatar` | `Avatar` takes `name` for its initials |
| Resizable, Scroll Area | `ResizablePanelGroup`, `ResizablePanel`, `ScrollArea`, `scrollbarTheme` | `nsh/base` | |
| (lucide-react) | `Icon` | `Image` template | `name` is the Lucide name; color follows the control's text (`Foreground` context) unless a `text-*` class is given |

## Deviations from shadcn/ui, and why

NSH has no DOM, no `asChild` and no CSS cascade, so a few shapes differ. Each keeps shadcn/ui's names.

- **Triggers are a prop** (`DropdownMenu`, `ContextMenu`, `Popover`, `HoverCard`, `Select`): `nsh/base` anchors the
  popup to the element it renders, so there is no `…Trigger` child and no `…Content` wrapper.
- **`Dialog` is root and content in one**: the root is the panel. Open it from state; there is no `DialogTrigger`.
- **One modal layer under `Dialog` and `Sheet`** (NSH Design’s internal `ModalLayer`): `nsh/base`'s `Dialog` for the focus trap,
  Escape and the dialog's name, with the kit's own `bg-black/50` backdrop, hidden from screen readers and no Tab stop.
  `nsh/base`'s own backdrop (`backdropClass`, and `Sheet`'s) is an unnamed pressable view, which Windows UI Automation
  exposes as a focusable Button over the window (win2 150% run, #2516). The layer fades in and out as one.
- **`Select` takes `items`** (`{ value, title }[]`) instead of `SelectItem` children: NSH's select draws the list
  itself.
- **`Tooltip` takes `content`** (a string), the trigger as its child.
- **No inherited text color**: NSH text does not inherit from a parent view, so a control passes its foreground to
  its children through the `Foreground` context, and `renderContent()` wraps a bare string child in a styled `Text`.
  Components call it in a binding (`() => renderContent(props.children, …)`), so a child that reads a signal
  (`<Badge>{ready() ? "Ready" : "Loading"}</Badge>`) follows it; a call made once would keep its first words.
- **`leading-snug` where shadcn/ui writes `leading-none`** (`Badge`, `Label`, `Switch`, `Checkbox`, `RadioGroup`,
  `DialogTitle`, `CardTitle`): an NSH `Text` clips its glyphs to its line box, so a 1.0 line height cuts the
  descenders (`g`, `y`) at 100 % scale on Windows. Kit text never uses `leading-none`.
- **Kit extensions** (marked above): `Badge` / `Alert` `success` and `warning`, `Card` `size` / `variant`, `TabsList`
  `chips`, `Progress` / `Spinner` `label`, `QrCode`.

## The kit's own words

The kit says a few words itself (a close button's label, a spinner's "Loading", a select placeholder, a toast's
"Dismiss"). They are English until the app calls `setUiStrings(() => ({ … }))` once with its translations (`App.tsx`),
so the kit stays free of the app's i18n.

## Extending the kit

1. Add reusable control variants and icon names upstream in [NSH Design](https://github.com/aimpact-inc/nsh-design).
   Include a gallery example and a test with the shared change.
2. Pin the reviewed commit in `nsh.json` and resolve `nsh.lock` with `nsh check`. Keep app-specific components,
   local fonts and palette choices in the app.
3. Exercise the integration in `theme.fixture.tsx` and cover new tokens in `theme.test.tsx`.
   Show new controls in `src/features/gallery`. The two static SVG files in `assets/icons` belong to
   the brand-mark test fixture. `bun run icons:sync` maintains those copies and their license.
