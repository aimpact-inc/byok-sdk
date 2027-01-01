import { t } from "../../i18n.ts";
import { cleanup, signal, Text, View, type ViewRef } from "nsh";
import { addTranslations } from "nsh/i18n";
import translations from "./translations.json";
import brand from "../../../../brand.config.ts";
import { BridgeCallError, submitSecret } from "../../bridge.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import { previewHostState, setPreviewHostState, type HostGate } from "../../store.ts";
import { HostStateScreen } from "../shell/HostStateScreen.tsx";
import type { RecoveryCalls } from "../shell/RecoveryPanel.tsx";
import { Alert, AlertDescription, AlertTitle, Avatar, Badge, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Checkbox, Collapsible, CollapsibleTrigger, ContextMenu, ContextMenuItem, ContextMenuSeparator, Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Field, FieldDescription, FieldError, FieldLabel, HoverCard, Icon, Input, InputGroup, InputGroupAddon, InputGroupTextarea, Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemSeparator, ItemTitle, Kbd, Label, Popover, Progress, RadioGroup, RadioGroupItem, Select, Separator, Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, Sidebar, SidebarContent, SidebarGroup, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, Skeleton, Spinner, Switch, Tabs, TabsList, TabsTrigger, Textarea, type ToastNotify, Toggle, ToggleGroup, Tooltip } from "../../ui/index.ts";
import { Bubble, LinkText } from "../../components/index.ts";

const BLOCKED_EXTERNAL_URL = "https://evil.example/phish";

const BRAIN_ITEMS = [
  { value: "pi", title: "Pi Brain" },
  { value: "claude", title: "Claude Code" },
  { value: "codex", title: "Codex" },
  { value: "agy", title: "Antigravity" },
];

export function loadGalleryTranslations(): void {
  addTranslations(translations);
}

export interface GalleryScreenProps {
  onNotify: ToastNotify;
}

/**
 * Foundations Gallery: every src/ui component and Host-state token on one screen. Development builds
 * only; App.tsx mounts it behind the compile-time `process.env.NODE_ENV` check, so a release bundle
 * leaves this module out.
 */
export function GalleryScreen(props: GalleryScreenProps) {
  // Derived inside the component so the module has no top-level reads that could keep it in a bundle.
  const allowedOrigin = brand.externalOrigins[0] ?? "https://example.org";
  const allowedUrl = `${allowedOrigin}/docs`;
  const allowlist = brand.externalOrigins.length > 0 ? brand.externalOrigins : [allowedOrigin];

  const standardInput = signal("");
  const notesInput = signal("");
  const secretValue = signal("");
  const secretStatus = signal<() => string>(() => t("gallery.secretPending"));
  const secretSubmitting = signal(false);

  const autosaveEnabled = signal(true);
  const termsAccepted = signal(false);
  const partialSelection = signal(true);
  const selectedBrain = signal<string | null>("pi");
  const activeTab = signal<"overview" | "tokens" | "states">("overview");
  const disclosureOpen = signal(false);

  const dialogOpen = signal(false);
  let openDialogButton: ViewRef | undefined;
  let doneDialogButton: ViewRef | undefined;
  cleanup(() => {
    openDialogButton = undefined;
    doneDialogButton = undefined;
  });
  const sheetOpen = signal(false);
  const menuOpen = signal(false);
  const popoverOpen = signal(false);
  const menuSelection = signal("None");
  const linkStatus = signal<() => string>(() => t("gallery.linkReady"));
  const composerInput = signal("");
  const settingsRowOn = signal(true);
  const density = signal("comfortable");
  const boldOn = signal(true);
  const italicOn = signal(false);
  const activeNav = signal("inbox");

  // The Host state screen preview answers the preview state: the screen shows for any state but running.
  const previewGate = (): HostGate | null => {
    const current = previewHostState();
    return current === null || current.state === "running" ? null : current.state;
  };
  const previewRecovery: RecoveryCalls = {
    readShellView: async () => ({
      host: previewHostState(),
      restore: { version: "0.1.0", at: "2026-12-01T09:30:00.000Z" },
      restoreError: null,
      aside: [],
    }),
    restartHost: async () => props.onNotify("info", () => t("gallery.hostScreenPressed")),
    restore: async () => props.onNotify("info", () => t("gallery.hostScreenPressed")),
    startFresh: async () => props.onNotify("info", () => t("gallery.hostScreenPressed")),
    exportDiagnostics: async () => ({ path: "~/Downloads/problem-report-preview.json", inReports: true }),
  };

  const handleSubmitSecret = async () => {
    if (!secretValue() || secretSubmitting()) {
      return;
    }
    secretSubmitting.set(true);
    try {
      await submitSecret({
        clearSecret: () => secretValue.set(""),
        buildPayload: () => ({
          op: "replace_secret",
          profileRef: "foundations-demo",
          secret: secretValue(),
        }),
      });
      secretStatus.set(() => t("gallery.secretSubmitted"));
      props.onNotify("success", () => t("gallery.credentialSubmitted"), () => t("gallery.credentialDescription"));
    } catch (error) {
      const code = error instanceof BridgeCallError ? error.code : "method_failed";
      secretStatus.set(() => t("gallery.secretFailed", { code }));
      props.onNotify("warning", () => t("gallery.bridgeUnavailable"), () => t("gallery.bridgeCode", { code }));
    } finally {
      secretSubmitting.set(false);
    }
  };

  const handleOpenAllowedLink = async (href: string) => {
    const opened = await openAllowedExternalUrl(href, allowlist);
    linkStatus.set(() => t(opened ? "gallery.linkOpened" : "gallery.linkBlocked", { href }));
  };

  const handleOpenBlockedLink = async (href: string) => {
    const opened = await openAllowedExternalUrl(href);
    linkStatus.set(() => t(opened ? "gallery.linkOpened" : "gallery.linkBlocked", { href }));
  };

  return (
    <View testID="gallery-section" class="gap-6">
      {/* Actions & Semantic Status */}
      <Card size="sm">
        <CardHeader>
          <CardTitle>{t("gallery.actions")}</CardTitle>
          <CardDescription>
            {t("gallery.actionsDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button onPress={() => props.onNotify("info", () => t("gallery.primaryAction"))}>
              {t("gallery.primary")}
            </Button>
            <Button variant="secondary">{t("gallery.secondary")}</Button>
            <Button variant="outline">{t("gallery.outline")}</Button>
            <Button variant="ghost">{t("gallery.ghost")}</Button>
            <Button variant="destructive">{t("gallery.danger")}</Button>
            <Button size="sm" loading>
              {t("gallery.loading")}
            </Button>
            <Button variant="outline" size="sm" disabled>
              {t("gallery.disabled")}
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              accessibilityLabel={t("gallery.refresh")}
              onPress={() => props.onNotify("info", () => t("gallery.refreshed"))}
            >
              <Icon name="refresh-cw" />
            </Button>
          </View>
          <Separator />
          <View class="flex-row flex-wrap items-center gap-2">
            <Badge variant="secondary">{t("gallery.neutral")}</Badge>
            <Badge variant="default">{t("gallery.primary")}</Badge>
            <Badge variant="success" accessibilityLabel={t("gallery.success")}>✓{t("gallery.success")}</Badge>
            <Badge variant="warning" accessibilityLabel={t("gallery.warning")}>!{t("gallery.warning")}</Badge>
            <Badge variant="destructive" accessibilityLabel={t("gallery.danger")}>×{t("gallery.danger")}</Badge>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-xs font-medium text-muted-foreground">{t("gallery.hostPreview")}</Text>
            <Button
              testID="host-preview-starting"
              size="sm"
              variant="ghost"
              onPress={() => setPreviewHostState({ state: "starting", pid: 4100 })}
            >
              {t("host.starting")}
            </Button>
            <Button
              testID="host-preview-running"
              size="sm"
              variant="ghost"
              onPress={() => setPreviewHostState({ state: "running", pid: 4100, activeWork: 2 })}
            >
              {t("host.running")}
            </Button>
            <Button
              testID="host-preview-restarting"
              size="sm"
              variant="ghost"
              onPress={() => setPreviewHostState({ state: "restarting", inMs: 2500, reason: "crash" })}
            >
              {t("host.restarting")}
            </Button>
            <Button
              testID="host-preview-stopped"
              size="sm"
              variant="ghost"
              onPress={() =>
                setPreviewHostState({
                  state: "stopped",
                  pid: 4100,
                  reason: "clean",
                  storeRefused: false,
                })
              }
            >
              {t("host.stopped")}
            </Button>
            <Button
              testID="host-preview-refused"
              size="sm"
              variant="ghost"
              onPress={() =>
                setPreviewHostState({
                  state: "stopped",
                  pid: 4100,
                  reason: "store refused",
                  storeRefused: true,
                })
              }
            >
              {t("gallery.hostRefused")}
            </Button>
            <Button
              testID="host-preview-failed"
              size="sm"
              variant="ghost"
              onPress={() => setPreviewHostState({ state: "failed", reason: "exit 1" })}
            >
              {t("host.failed")}
            </Button>
          </View>
        </CardContent>
      </Card>

      {/* The whole-window Host state screen (#2701) for the preview state above, with stand-in recovery calls. */}
      <Card size="sm" testID="gallery-host-screen">
        <CardHeader>
          <CardTitle>{t("gallery.hostScreen")}</CardTitle>
          <CardDescription>{t("gallery.hostScreenDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <If
            when={previewGate()}
            else={<Empty>
              <EmptyHeader>
                <EmptyTitle>{t("gallery.hostScreenRunning")}</EmptyTitle>
                <If when={t("gallery.hostScreenPick")}>
                  <EmptyDescription>{t("gallery.hostScreenPick")}</EmptyDescription>
                </If>
              </EmptyHeader>
            </Empty>}
          >
            {(gate) => (
              <Card size="xs" testID="gallery-host-screen-frame" class="h-150 overflow-hidden">
                <HostStateScreen gate={gate()} host={previewHostState()} recovery={previewRecovery} />
              </Card>
            )}
          </If>
        </CardContent>
      </Card>

      {/* Inputs & Option A Secret Boundary */}
      <Card size="sm">
        <CardHeader>
          <CardTitle>{t("gallery.inputs")}</CardTitle>
          <CardDescription>
            {t("gallery.inputsDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Field>
            <FieldLabel>{t("gallery.workspaceLabel")}</FieldLabel>
            <Input
              testID="text-input"
              value={standardInput()}
              placeholder={t("gallery.workspacePlaceholder")}
              accessibilityLabel={t("gallery.workspaceName")}
              onChange={(e) => standardInput.set(e.value)}
            />
            <If when={t("gallery.workspaceFont")}>
              <FieldDescription>{t("gallery.workspaceFont")}</FieldDescription>
            </If>
          </Field>
          <Field>
            <FieldLabel>{t("gallery.validation")}</FieldLabel>
            <Input value="bad/path" invalid accessibilityLabel={t("gallery.invalidExample")} />
            <FieldError>{t("gallery.validationError")}</FieldError>
          </Field>
          <Field>
            <FieldLabel>{t("gallery.notesLabel")}</FieldLabel>
            <Textarea
              testID="text-area"
              value={notesInput()}
              placeholder={t("gallery.notesPlaceholder")}
              accessibilityLabel={t("gallery.notesName")}
              onChange={(e) => notesInput.set(e.value)}
            />
          </Field>
          <Separator />
          <Field>
            <FieldLabel required>{t("gallery.secretLabel")}</FieldLabel>
            <View class="flex-row items-center gap-2">
              <View class="flex-1">
                <Input
                  testID="secret-input"
                  value={secretValue()}
                  placeholder="sk-..."
                  accessibilityLabel={t("gallery.secretName")}
                  onChange={(e) => secretValue.set(e.value)}
                  onSubmit={handleSubmitSecret}
                  type="password"
                />
              </View>
              <Button
                testID="secret-submit"
                loading={secretSubmitting()}
                disabled={!secretValue()}
                onPress={handleSubmitSecret}
              >
                {t("gallery.submitKey")}
              </Button>
            </View>
            <If when={t("gallery.secretDescription")}>
              <FieldDescription>{t("gallery.secretDescription")}</FieldDescription>
            </If>
          </Field>
          <Text testID="secret-status" class="text-xs text-muted-foreground">
            {t("gallery.secretStatus", { status: secretStatus()() })}
          </Text>
        </CardContent>
      </Card>

      {/* Selection & Disclosure */}
      <Card size="sm">
        <CardHeader>
          <CardTitle>{t("gallery.controls")}</CardTitle>
          <CardDescription>
            {t("gallery.controlsDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <View class="flex-row flex-wrap items-center gap-6">
            <Switch
              testID="toggle-autosave"
              checked={autosaveEnabled()}
              label={autosaveEnabled() ? t("gallery.autosaveOn") : t("gallery.autosaveOff")}
              onChange={(checked) => autosaveEnabled.set(checked)}
            />
            <Checkbox
              testID="check-terms"
              checked={termsAccepted()}
              label={termsAccepted() ? t("gallery.auditConfirmed") : t("gallery.auditConfirm")}
              onChange={(checked) => termsAccepted.set(checked)}
            />
            <Checkbox
              testID="check-partial"
              indeterminate={partialSelection()}
              checked={!partialSelection()}
              label={t("gallery.partialSelection")}
              onChange={() => partialSelection.update((value) => !value)}
            />
          </View>
          <View class="flex-row flex-wrap items-center gap-4">
            <View class="w-56">
              <Select
                testID="brain-select"
                items={BRAIN_ITEMS}
                value={selectedBrain()}
                accessibilityLabel={t("gallery.brain")}
                onValueChange={(value) => selectedBrain.set(value)}
              />
            </View>
            <Tabs value={activeTab()} onValueChange={(value) => activeTab.set(value as "overview" | "tokens" | "states")}>
              <TabsList accessibilityLabel={t("gallery.sections")}>
                <TabsTrigger testID="tab-overview" value="overview">
                  {t("gallery.tab.overview")}
                </TabsTrigger>
                <TabsTrigger testID="tab-tokens" value="tokens">
                  {t("gallery.tab.tokens")}
                </TabsTrigger>
                <TabsTrigger testID="tab-states" value="states">
                  {t("gallery.tab.states")}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </View>
          <Text testID="tab-selection-label" class="text-xs text-muted-foreground">
            {t("gallery.selection", { tab: t(`gallery.tab.${activeTab()}`), brain: selectedBrain() ?? t("gallery.none") })}
          </Text>
          <Card size="xs">
            <Collapsible
              open={disclosureOpen()}
              trigger={
                <View class="flex-row items-center justify-between gap-2">
                  <CollapsibleTrigger testID="disclosure-trigger" open={disclosureOpen()} onOpenChange={(nextOpen) => disclosureOpen.set(nextOpen)}>{t("gallery.invariants")}</CollapsibleTrigger>
                  <Text class="text-xs text-muted-foreground">{disclosureOpen() ? t("gallery.expanded") : t("gallery.collapsed")}</Text>
                </View>
              }
            >
              <View class="gap-2 border-t border-border pt-2">
              <Text class="text-xs text-foreground">
                {t("gallery.invariantsDetail")}
              </Text>
              </View>
            </Collapsible>
          </Card>
        </CardContent>
      </Card>

      {/* Surfaces, Lists & Feedback */}
      <Card size="sm">
        <CardHeader>
          <CardTitle>{t("gallery.surfaces")}</CardTitle>
        </CardHeader>
        <CardContent>
          <Item
            size="sm"
            testID="list-item-demo"
            selected
            onPress={() => props.onNotify("info", () => t("gallery.selectedWriter"))}
            accessibilityLabel="Writer Bot"
            class="px-3 py-2"
          >
            <ItemMedia><Avatar name="Writer Bot" class="size-6" /></ItemMedia>
            <ItemContent class="gap-0.5">
              <ItemTitle>Writer Bot</ItemTitle>
              <If when={t("gallery.readyOnPi")}>
                <ItemDescription>{t("gallery.readyOnPi")}</ItemDescription>
              </If>
            </ItemContent>
            <ItemActions><Badge variant="success" accessibilityLabel={t("conversation.state.idle")}>●{t("conversation.state.idle")}</Badge></ItemActions>
          </Item>
          <View class="flex-row flex-wrap items-center gap-4">
            <Spinner label={t("gallery.syncing")} />
            <View class="w-40 gap-1.5">
              <Skeleton class="w-full" />
              <Skeleton class="w-28" />
            </View>
          </View>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t("gallery.empty")}</EmptyTitle>
              <If when={t("gallery.emptyDescription")}>
                <EmptyDescription>{t("gallery.emptyDescription")}</EmptyDescription>
              </If>
            </EmptyHeader>
          </Empty>
        </CardContent>
      </Card>

      {/* Texture & Platform Look (ADR-054) */}
      <Card size="sm" testID="gallery-texture">
        <CardHeader>
          <CardTitle>{t("gallery.texture")}</CardTitle>
          <CardDescription>{t("gallery.textureDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <View class="items-end">
            <Bubble testID="gallery-bubble" class="max-w-xl">{t("gallery.bubbleSample")}</Bubble>
          </View>
          <InputGroup testID="gallery-composer-frame" class="rounded-2xl">
            <InputGroupTextarea
              testID="gallery-composer"
              value={composerInput()}
              placeholder={t("gallery.composerPlaceholder")}
              accessibilityLabel={t("gallery.composerLabel")}
              onChange={(e) => composerInput.set(e.value)}
            />
            <InputGroupAddon>
              <View class="flex-1" />
              <Button
                testID="gallery-composer-send"
                size="icon-sm"
                accessibilityLabel={t("gallery.composerSend")}
                disabled={composerInput().trim() === ""}
                onPress={() => composerInput.set("")}
                class="rounded-full"
              >
                <Icon name="arrow-up" />
              </Button>
            </InputGroupAddon>
          </InputGroup>
          <ItemGroup testID="gallery-settings-group" class="rounded-xl border border-border">
            <Item testID="gallery-settings-row">
              <ItemMedia variant="icon">
                <Icon name="monitor" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{t("gallery.settingsRowTitle")}</ItemTitle>
                <ItemDescription>{t("gallery.settingsRowDescription")}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  testID="gallery-settings-switch"
                  checked={settingsRowOn()}
                  accessibilityLabel={t("gallery.settingsRowTitle")}
                  onChange={(checked) => settingsRowOn.set(checked)}
                />
              </ItemActions>
            </Item>
            <ItemSeparator />
            <Item testID="gallery-settings-row-plain">
              <ItemMedia variant="icon">
                <Icon name="sun" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{t("gallery.settingsRowPlain")}</ItemTitle>
                <ItemDescription>{t("gallery.settingsRowPlainDescription")}</ItemDescription>
              </ItemContent>
            </Item>
          </ItemGroup>
          <View class="gap-3">
            <Alert
              variant="success"
              testID="gallery-notice-success"
            >
              <AlertTitle>{t("gallery.noticeSafeTitle")}</AlertTitle>
              <If when={t("gallery.noticeSafeDescription")}>
                <AlertDescription>{t("gallery.noticeSafeDescription")}</AlertDescription>
              </If>
            </Alert>
            <View class="flex-row">
              <Button testID="gallery-notice-action">{t("gallery.noticeAction")}</Button>
            </View>
            <Alert variant="default" testID="gallery-notice-info">
              <AlertTitle>{t("gallery.noticeInfo")}</AlertTitle>
            </Alert>
            <Alert variant="warning" testID="gallery-notice-warning">
              <AlertTitle>{t("gallery.noticeWarning")}</AlertTitle>
            </Alert>
            <Alert variant="destructive" testID="gallery-notice-danger">
              <AlertTitle>{t("gallery.noticeDanger")}</AlertTitle>
            </Alert>
          </View>
        </CardContent>
      </Card>

      {/* The rest of the kit (src/ui/README.md): sizes, toggles, keys, progress, radios, cards, menus, sidebar. */}
      <Card size="sm" testID="gallery-kit">
        <CardHeader>
          <CardTitle>{t("gallery.kit")}</CardTitle>
          <CardDescription>{t("gallery.kitDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button size="xs">{t("gallery.size.xs")}</Button>
            <Button size="sm">{t("gallery.size.sm")}</Button>
            <Button>{t("gallery.size.default")}</Button>
            <Button size="lg">{t("gallery.size.lg")}</Button>
            <Button variant="link">{t("gallery.link")}</Button>
            <Button variant="outline" size="icon-xs" accessibilityLabel={t("gallery.refreshXs")}>
              <Icon name="refresh-cw" />
            </Button>
            <Button variant="outline" size="icon" accessibilityLabel={t("gallery.refreshIcon")}>
              <Icon name="refresh-cw" />
            </Button>
            <Button variant="secondary">
              <Icon name="plus" />
              {t("gallery.withIcon")}
            </Button>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Badge variant="outline">{t("gallery.outline")}</Badge>
            <Badge variant="ghost">{t("gallery.ghost")}</Badge>
            <Kbd>⌘K</Kbd>
            <Kbd>⇧⌘G</Kbd>
            <ToggleGroup>
              <Toggle variant="outline" size="sm" pressed={boldOn()} onPressedChange={(next) => boldOn.set(next)} accessibilityLabel={t("gallery.bold")}>
                <Icon name="bold" />
              </Toggle>
              <Toggle variant="outline" size="sm" pressed={italicOn()} onPressedChange={(next) => italicOn.set(next)} accessibilityLabel={t("gallery.italic")}>
                <Icon name="italic" />
              </Toggle>
            </ToggleGroup>
            <HoverCard trigger={<Button variant="link">{t("gallery.hoverCard")}</Button>}>
              <View class="flex-row gap-3">
                <Avatar name="Writer Bot" />
                <View class="flex-1 gap-1">
                  <Text class="text-sm font-semibold text-popover-foreground">Writer Bot</Text>
                  <Text class="text-sm text-muted-foreground">{t("gallery.readyOnPi")}</Text>
                </View>
              </View>
            </HoverCard>
          </View>
          <Separator />
          <View class="flex-row flex-wrap items-start gap-6">
            <View class="w-64 gap-3">
              <Label>{t("gallery.density")}</Label>
              <RadioGroup accessibilityLabel={t("gallery.density")} value={density()} onValueChange={(value) => density.set(value)}>
                <RadioGroupItem value="compact" label={t("gallery.density.compact")} />
                <RadioGroupItem value="comfortable" label={t("gallery.density.comfortable")} />
                <RadioGroupItem value="spacious" label={t("gallery.density.spacious")} disabled />
              </RadioGroup>
              <Progress value={66} label={t("gallery.progress")} valueText="66%" />
              <View class="flex-row items-center gap-2">
                <Avatar name="Ada" class="size-6" />
                <Avatar name="Grace Hopper" />
                <Avatar name="Linus" class="size-10" />
              </View>
            </View>
            <View class="min-w-64 flex-1 gap-3">
              <Card size="xs" variant="muted">
                <CardHeader>
                  <CardTitle>{t("gallery.cardMuted")}</CardTitle>
                </CardHeader>
                <CardContent>
                  <Text class="text-sm text-muted-foreground">{t("gallery.cardMutedDescription")}</Text>
                </CardContent>
              </Card>
              <Card size="xs" variant="warning">
                <CardHeader>
                  <CardTitle>{t("gallery.cardWarning")}</CardTitle>
                </CardHeader>
              </Card>
              <ContextMenu
                trigger={
                  <View class="h-16 items-center justify-center rounded-lg border border-dashed border-border">
                    <Text class="text-sm text-muted-foreground">{t("gallery.contextHint")}</Text>
                  </View>
                }
              >
                <ContextMenuItem icon="copy" shortcut="⌘C" onSelect={() => menuSelection.set("Logs")}>
                  {t("gallery.copy")}
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem icon="trash-2" variant="destructive" onSelect={() => menuSelection.set("Reset")}>
                  {t("gallery.reset")}
                </ContextMenuItem>
              </ContextMenu>
            </View>
            <Sidebar class="h-56 w-56 rounded-lg border border-border">
              <SidebarContent>
                <SidebarGroup>
                  <SidebarGroupLabel>{t("gallery.sidebar")}</SidebarGroupLabel>
                  <SidebarMenu>
                    <SidebarMenuButton icon="inbox" isActive={activeNav() === "inbox"} onPress={() => activeNav.set("inbox")}>
                      {t("gallery.nav.inbox")}
                    </SidebarMenuButton>
                    <SidebarMenuButton icon="message-square" isActive={activeNav() === "threads"} onPress={() => activeNav.set("threads")}>
                      {t("gallery.nav.threads")}
                    </SidebarMenuButton>
                    <SidebarMenuButton icon="archive" isActive={activeNav() === "archive"} onPress={() => activeNav.set("archive")}>
                      {t("gallery.nav.archive")}
                    </SidebarMenuButton>
                  </SidebarMenu>
                </SidebarGroup>
              </SidebarContent>
            </Sidebar>
          </View>
        </CardContent>
      </Card>

      {/* Overlays & External Link UI Allowlist */}
      <Card size="sm">
        <CardHeader>
          <CardTitle>{t("gallery.overlays")}</CardTitle>
          <CardDescription>
            {t("gallery.overlaysDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button
              testID="open-dialog-btn"
              variant="outline"
              ref={(node) => {
                openDialogButton = node;
              }}
              onPress={() => dialogOpen.set(true)}
            >
              {t("gallery.openDialog")}
            </Button>
            <Button testID="open-sheet-btn" variant="outline" onPress={() => sheetOpen.set(true)}>
              {t("gallery.openSheet")}
            </Button>
            <Button
              testID="toast-trigger-btn"
              variant="secondary"
              onPress={() => props.onNotify("info", () => t("gallery.notice"), () => t("gallery.noticeDescription"))}
            >
              {t("gallery.showToast")}
            </Button>
            <Tooltip content={t("gallery.shortcuts")}>
              <Popover
                open={popoverOpen()}
                onOpenChange={(next) => popoverOpen.set(next)}
                trigger={
                  <Button testID="open-popover-btn" variant="ghost">
                    {t("gallery.popover")}
                  </Button>
                }
              >
                <View class="gap-1">
                  <Text class="text-xs font-medium text-popover-foreground">{t("gallery.inspector")}</Text>
                  <Text class="text-xs text-muted-foreground">{t("gallery.inspectorDescription")}</Text>
                </View>
              </Popover>
            </Tooltip>
            <DropdownMenu
              open={menuOpen()}
              onOpenChange={(next) => menuOpen.set(next)}
              trigger={
                <Button testID="open-menu-btn" variant="outline">
                  {t("gallery.commandMenu")}
                </Button>
              }
            >
              <DropdownMenuLabel>{t("gallery.commandMenu")}</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={menuSelection() === "Logs"}
                onSelect={() => menuSelection.set("Logs")}
              >{t("gallery.inspectLogs")}</DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                icon="refresh-cw"
                onSelect={() => menuSelection.set("Reset")}
                variant="destructive"
              >{t("gallery.reset")}</DropdownMenuItem>
            </DropdownMenu>
          </View>
          <Separator />
          <View class="flex-row flex-wrap items-center gap-4">
            <LinkText
              testID="link-allowed"
              label={t("gallery.allowedLink")}
              href={allowedUrl}
              onOpen={handleOpenAllowedLink}
            />
            <Button
              testID="link-blocked"
              variant="outline"
              size="sm"
              onPress={() => handleOpenBlockedLink(BLOCKED_EXTERNAL_URL)}
            >
              {t("gallery.blockedLink")}
            </Button>
            <Text testID="link-status" class="text-xs text-muted-foreground">
              {t("gallery.linkStatus", { status: linkStatus()() })}
            </Text>
          </View>
        </CardContent>
        <CardFooter>
          <Text class="text-xs text-muted-foreground">
            {t("gallery.capabilities", { item: t(`gallery.menu.${menuSelection()}`) })}
          </Text>
        </CardFooter>
      </Card>

      <Dialog
        testID="demo-dialog"
        open={dialogOpen()}
        onOpenChange={(open) => dialogOpen.set(open)}
        initialFocusRef={() => doneDialogButton}
        onReturnFocus={() => openDialogButton?.focus()}
      >
        <DialogHeader>
          <DialogTitle>{t("gallery.dialog")}</DialogTitle>
          <DialogDescription>{t("gallery.dialogDescription")}</DialogDescription>
        </DialogHeader>
        <Text class="text-sm text-foreground">
          {t("gallery.dialogDetail")}
        </Text>
        <DialogFooter>
          <Button
            testID="dialog-close-confirm"
            ref={(node) => {
              doneDialogButton = node;
            }}
            onPress={() => dialogOpen.set(false)}
          >
            {t("gallery.done")}
          </Button>
        </DialogFooter>
      </Dialog>

      <Sheet testID="demo-sheet" open={sheetOpen()} accessibilityLabel={t("gallery.sheet")} onOpenChange={(open) => sheetOpen.set(open)}>
        <SheetHeader>
          <SheetTitle>{t("gallery.sheet")}</SheetTitle>
          <SheetDescription>{t("gallery.sheetDescription")}</SheetDescription>
        </SheetHeader>
        <SheetContent>
          <Field>
            <FieldLabel>{t("gallery.workspaceLabel")}</FieldLabel>
            <Input value={standardInput()} accessibilityLabel={t("gallery.workspaceName")} onChange={(e) => standardInput.set(e.value)} />
          </Field>
        </SheetContent>
        <SheetFooter>
          <Button variant="outline" onPress={() => sheetOpen.set(false)}>
            {t("common.close")}
          </Button>
        </SheetFooter>
      </Sheet>
    </View>
  );
}
