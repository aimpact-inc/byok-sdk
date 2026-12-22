import { Text, View } from "nsh";
import type {
  InstalledPluginView,
  PluginAttention,
  PluginCard,
  PluginConsequence,
  PluginDraftView,
  PluginKeyView,
  PluginRefusal,
  PluginStatus,
  PluginsView,
  PluginWriteView,
} from "../../../../src/bridge/domains/plugins.ts";
import { formatNames, t } from "../../i18n.ts";
import { scheduleText } from "../threads/schedule.ts";
import { PageIntro, Section, settingsLook } from "./SettingsLayout.tsx";
import {
  Alert,
  AlertTitle,
  Badge,
  type BadgeVariant,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleTrigger,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner,
  cn,
} from "../../ui/index.ts";

/**
 * The one action that runs, and what it runs on: a plugin ID, a shipped plugin's name, a draft's lineage ID, a key's
 * entry, a write ID, or "" for a folder.
 */
export type PluginsAction =
  | "install" | "inspect" | "approve" | "upgrade" | "revoke" | "uninstall" | "key" | "removeKey" | "check" | "dismiss";
export interface PluginsRunning {
  readonly action: PluginsAction;
  readonly target: string;
}

/** The Host's refusal of an action, or an error text that is already in the app language. */
export type PluginsFailure = string | { readonly action: PluginsAction; readonly code: PluginRefusal };

/** The card waiting for the person's answer, and what approving it does. */
export interface PluginsReview {
  readonly card: PluginCard;
  readonly purpose: "install" | "update" | "turnOn";
  /** The Bots ticked now. */
  readonly bots: readonly string[];
}

export interface PluginsPanelProps {
  /** The last list that was read. Without a list, the panel is loading until `failure` is set. */
  view: PluginsView | undefined;
  running: PluginsRunning | null;
  failure: PluginsFailure | null;
  /** What the last Update found, when it changed nothing the person has to approve. */
  notice: { readonly outcome: "current" | "upgraded"; readonly name: string } | null;
  /** The Bots the person can choose for a plugin's tools. */
  bots: readonly { readonly id: string; readonly name: string }[];
  review: PluginsReview | null;
  /** The plugin as it was when the person opened Remove. */
  removing: InstalledPluginView | null;
  deleteData: boolean;
  /** Whether the card's Details are open; a new card opens with them folded. */
  detailsOpen: boolean;
  onDetailsOpenChange: (open: boolean) => void;
  onInstallFolder: () => void;
  onInstallShipped: (name: string) => void;
  /** A draft a conversation offered (#3412): its card opens, and nothing is installed until the person approves it. */
  onInstallDraft: (draft: PluginDraftView) => void;
  /** A newer version of an installed draft: it updates as Update does. */
  onUpdateDraft: (draft: PluginDraftView) => void;
  onUpdate: (plugin: InstalledPluginView) => void;
  onTurnOff: (plugin: InstalledPluginView) => void;
  onTurnOn: (plugin: InstalledPluginView) => void;
  onRemove: (plugin: InstalledPluginView) => void;
  /** Enter or replace one key: the owner opens the dialog, which is the only place that holds the value. */
  onEnterKey: (plugin: InstalledPluginView, key: PluginKeyView) => void;
  onRemoveKey: (plugin: InstalledPluginView, key: PluginKeyView) => void;
  onBotChange: (botId: string, on: boolean) => void;
  onApprove: () => void;
  onCancelReview: () => void;
  onDeleteDataChange: (on: boolean) => void;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  onCheckWrite: (write: PluginWriteView) => void;
  onDismissWrite: (write: PluginWriteView) => void;
}

/** A plugin in use is quiet; one that is off or cannot run says so (DESIGN.md §17). */
const STATUS_BADGE = {
  on: { variant: "ghost", symbol: "✓" },
  partial: { variant: "warning", symbol: "▲" },
  off: { variant: "secondary", symbol: "○" },
  unavailable: { variant: "danger", symbol: "✕" },
} as const satisfies Record<PluginStatus, { variant: BadgeVariant; symbol: string }>;

/** One plain sentence for each consequence on the card. A run's request is shown under its sentence, as written. */
function consequenceText(consequence: PluginConsequence): string {
  switch (consequence.kind) {
    case "reads":
      return t("plugins.card.reads", { source: consequence.source });
    case "asks":
      return t("plugins.card.asks", { action: consequence.action });
    case "signIn":
      return t("plugins.card.signIn", { source: consequence.source });
    case "usesSignIn":
      return t("plugins.card.usesSignIn", { source: consequence.source });
    case "secret":
      return t("plugins.card.secret", { title: consequence.title });
    case "runs":
      return t(consequence.on ? "plugins.card.runs" : "plugins.card.runsOff", {
        title: consequence.title, schedule: scheduleText(consequence.schedule),
      });
    case "author":
      return t("plugins.card.author");
    case "other":
      return t("plugins.card.other");
  }
}

/** A scheduled run's request, shown exactly as the plugin wrote it. */
const promptOf = (consequence: PluginConsequence) => (consequence.kind === "runs" ? consequence.prompt : undefined);

function failureText(failure: PluginsFailure): string {
  if (typeof failure === "string") return failure;
  // A revoke that could not be saved still closed the plugin's connections for this run.
  if (failure.code === "not_saved" && failure.action === "revoke") return t("plugins.refusal.not_saved_off");
  // Removing a plugin with its data stops at a key that stays.
  if (failure.code === "key_not_removed" && failure.action === "uninstall") return t("plugins.refusal.key_not_removed_kept");
  return t(`plugins.refusal.${failure.code}`);
}

const attentionText = (attention: PluginAttention) => t(`plugins.attention.${attention}`);

/** One key a plugin needs: Enter while none is stored, Replace and Remove once one is. */
function KeyRow(props: {
  keyView: PluginKeyView;
  /** The plugin's name for the key, with its host when two keys share that name. */
  label: string;
  plugin: string;
  disabled: boolean;
  running: PluginsRunning | null;
  onEnter: () => void;
  onRemove: () => void;
}) {
  const id = () => `plugin-key-${props.keyView.entry}`;
  const busy = (action: PluginsAction) => props.running?.action === action && props.running.target === props.keyView.entry;
  const names = () => ({ title: props.label, name: props.plugin });
  return (
    <View testID={id()} class="flex-row flex-wrap items-center gap-2">
      <Text class="flex-1 min-w-40 text-xs text-muted-foreground">{props.label}</Text>
      <Button
        testID={`${id()}-enter`}
        size="sm"
        variant="outline"
        loading={busy("key")}
        disabled={props.disabled}
        accessibilityLabel={t(props.keyView.stored === true ? "plugins.key.replaceNamed" : "plugins.key.enterNamed", names())}
        onPress={props.onEnter}
      >
        {t(props.keyView.stored === true ? "plugins.key.replace" : "plugins.key.enter")}
      </Button>
      <If when={props.keyView.stored === true}>
        <Button
          testID={`${id()}-remove`}
          size="sm"
          variant="ghost"
          loading={busy("removeKey")}
          disabled={props.disabled}
          accessibilityLabel={t("plugins.key.removeNamed", names())}
          onPress={props.onRemove}
        >
          {t("plugins.key.remove")}
        </Button>
      </If>
    </View>
  );
}

/** One installed plugin: its name, its state, the actions its state allows, and the keys it needs. */
function PluginRow(props: {
  plugin: InstalledPluginView;
  bots: PluginsPanelProps["bots"];
  disabled: boolean;
  running: PluginsRunning | null;
  onUpdate: () => void;
  onTurnOff: () => void;
  onTurnOn: () => void;
  onRemove: () => void;
  onEnterKey: (key: PluginKeyView) => void;
  onRemoveKey: (key: PluginKeyView) => void;
}) {
  const id = () => `plugin-${props.plugin.pluginId}`;
  const badge = () => STATUS_BADGE[props.plugin.status];
  const busy = (action: PluginsAction) => props.running?.action === action && props.running.target === props.plugin.pluginId;
  const botNames = () => props.plugin.bots.flatMap((botId) => props.bots.find((bot) => bot.id === botId)?.name ?? []);
  const line = () => {
    if (props.plugin.attention !== undefined) return attentionText(props.plugin.attention);
    return botNames().length === 0 ? "" : t("plugins.usedBy", { bots: formatNames(botNames()) });
  };
  const inUse = () => props.plugin.status === "on" || props.plugin.status === "partial";
  return (
    <View testID={id()} class={cn("flex-row flex-wrap items-center", settingsLook.row)}>
      <View class="flex-1 min-w-40 gap-0.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-sm font-medium text-foreground">{props.plugin.name}</Text>
          <If when={props.plugin.official}>
            <Badge testID={`${id()}-official`} variant="outline">{t("plugins.official")}</Badge>
          </If>
        </View>
        <If when={line() !== ""}>
          <Text class={cn("text-xs", props.plugin.attention === undefined ? "text-muted-foreground" : "text-destructive")}>
            {line()}
          </Text>
        </If>
      </View>
      <View class="shrink-0">
        <Badge
          testID={`${id()}-status`}
          variant={badge().variant}
          accessibilityLabel={t(`plugins.status.${props.plugin.status}`)}
        >
          {badge().symbol}
          {t(`plugins.status.${props.plugin.status}`)}
        </Badge>
      </View>
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={props.plugin.status !== "off"}>
          <Button
            testID={`${id()}-update`}
            size="sm"
            variant="outline"
            loading={busy("upgrade")}
            disabled={props.disabled}
            accessibilityLabel={t("plugins.updateNamed", { name: props.plugin.name })}
            onPress={props.onUpdate}
          >
            {t("plugins.update")}
          </Button>
        </If>
        <If when={inUse()}>
          <Button
            testID={`${id()}-off`}
            size="sm"
            variant="outline"
            loading={busy("revoke")}
            disabled={props.disabled}
            accessibilityLabel={t("plugins.turnOffNamed", { name: props.plugin.name })}
            onPress={props.onTurnOff}
          >
            {t("plugins.turnOff")}
          </Button>
        </If>
        <If when={props.plugin.status === "off"}>
          <Button
            testID={`${id()}-on`}
            size="sm"
            variant="outline"
            loading={busy("inspect")}
            disabled={props.disabled}
            accessibilityLabel={t("plugins.turnOnNamed", { name: props.plugin.name })}
            onPress={props.onTurnOn}
          >
            {t("plugins.turnOn")}
          </Button>
        </If>
        <Button
          testID={`${id()}-remove`}
          size="sm"
          variant="ghost"
          disabled={props.disabled}
          accessibilityLabel={t("plugins.removeNamed", { name: props.plugin.name })}
          onPress={props.onRemove}
        >
          {t("plugins.remove")}
        </Button>
      </View>
      <If when={props.plugin.keys.length > 0}>
        <View class="w-full gap-2">
          <Each of={props.plugin.keys} key={(key) => key.entry}>
            {(key) => (
              <KeyRow
                keyView={key()}
                label={props.plugin.keys.filter((other) => other.title === key().title).length > 1 ? `${key().title} · ${key().host}` : key().title}
                plugin={props.plugin.name}
                disabled={props.disabled}
                running={props.running}
                onEnter={() => props.onEnterKey(key())}
                onRemove={() => props.onRemoveKey(key())}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** A draft a conversation asked to install, by its name: Install opens its card, Update updates the installed one. */
function DraftRow(props: {
  draft: PluginDraftView;
  disabled: boolean;
  running: PluginsRunning | null;
  onInstall: () => void;
  onUpdate: () => void;
}) {
  const id = () => `plugin-draft-${props.draft.lineageId}`;
  const busy = () => props.running?.target === props.draft.lineageId;
  return (
    <View testID={id()} class={cn("flex-row flex-wrap items-center", settingsLook.row)}>
      <Text class="flex-1 min-w-40 text-sm font-medium text-foreground">{props.draft.name}</Text>
      <If
        when={props.draft.update}
        else={
          <Button
            testID={`${id()}-install`}
            size="sm"
            variant="outline"
            loading={busy()}
            disabled={props.disabled}
            accessibilityLabel={t("plugins.installNamed", { name: props.draft.name })}
            onPress={props.onInstall}
          >
            {t("plugins.install")}
          </Button>
        }
      >
        <Button
          testID={`${id()}-update`}
          size="sm"
          variant="outline"
          loading={busy()}
          disabled={props.disabled}
          accessibilityLabel={t("plugins.updateNamed", { name: props.draft.name })}
          onPress={props.onUpdate}
        >
          {t("plugins.update")}
        </Button>
      </If>
    </View>
  );
}

/** A write whose outcome is not known: what it was, and the service's answer once it gave one. It is never resent. */
function WriteRow(props: {
  write: PluginWriteView;
  disabled: boolean;
  running: PluginsRunning | null;
  onCheck: () => void;
  onDismiss: () => void;
}) {
  const id = () => `plugin-write-${props.write.id}`;
  const busy = (action: PluginsAction) => props.running?.action === action && props.running.target === props.write.id;
  const text = () => t(`plugins.write.${props.write.state}`, { title: props.write.title });
  return (
    <View testID={id()} class={cn("flex-row flex-wrap items-start", settingsLook.row)}>
      <View class="flex-1 min-w-40 gap-1">
        <Text class="text-sm text-foreground">{text()}</Text>
        <Text class="text-xs text-muted-foreground">
          {props.write.plugin === undefined ? t("plugins.write.fromRemoved") : t("plugins.write.from", { plugin: props.write.plugin })}
        </Text>
        <If when={props.write.answer}>
          {(answer) => (
            <View selectable testID={`${id()}-answer`} class="rounded-md bg-muted px-3 py-2">
              <Text class="text-sm text-foreground">{answer()}</Text>
            </View>
          )}
        </If>
      </View>
      <If when={props.write.state !== "sending"}>
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={props.write.state === "unknown"}>
            <Button
              testID={`${id()}-check`}
              size="sm"
              variant="outline"
              loading={busy("check")}
              disabled={props.disabled}
              accessibilityLabel={t("plugins.write.checkNamed", { title: props.write.title })}
              onPress={props.onCheck}
            >
              {t("common.checkAgain")}
            </Button>
          </If>
          <Button
            testID={`${id()}-dismiss`}
            size="sm"
            variant="ghost"
            loading={busy("dismiss")}
            disabled={props.disabled}
            accessibilityLabel={t("plugins.write.dismissNamed", { title: props.write.title })}
            onPress={props.onDismiss}
          >
            {t("plugins.write.dismiss")}
          </Button>
        </View>
      </If>
    </View>
  );
}

/** One line under Details, only when it has something to list. */
function DetailLine(props: { testID: string; text: string; shown: boolean }) {
  return (
    <If when={props.shown}>
      <View selectable testID={props.testID}>
        <Text class="text-xs text-muted-foreground">{props.text}</Text>
      </View>
    </If>
  );
}

/**
 * The install card (PRD §6.2 step 4): who made the plugin, one plain sentence for each thing it will do, each
 * scheduled run's request exactly as written, and the Bots that may use its tools. Versions, the services it connects
 * to, its Skills and the places it shows in the app are folded under Details.
 */
function CardBody(props: {
  review: PluginsReview;
  bots: PluginsPanelProps["bots"];
  disabled: boolean;
  failure: string | null;
  detailsOpen: boolean;
  onDetailsOpenChange: (open: boolean) => void;
  onBotChange: (botId: string, on: boolean) => void;
}) {
  const card = () => props.review.card;
  const consequences = () => card().consequences.map((consequence, index) => ({ consequence, index }));
  return (
    <DialogBody class="gap-4">
      <View class="gap-1">
        <If when={card().description}>
          {(description) => <Text class="text-sm text-foreground">{description()}</Text>}
        </If>
        <Text class="text-xs text-muted-foreground">
          {card().official ? t("plugins.card.official") : t("plugins.card.local")}
        </Text>
      </View>
      <If when={card().blocked}>
        {(block) => (
          <Alert testID="plugins-card-blocked" variant="destructive">
            <AlertTitle>{t(`plugins.card.blocked.${block()}`)}</AlertTitle>
          </Alert>
        )}
      </If>
      <View class="gap-2">
        <Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">
          {props.review.purpose === "update" ? t("plugins.card.whatChanges") : t("plugins.card.what")}
        </Text>
        <If
          when={consequences().length > 0}
          else={<Text class="text-sm text-foreground">{t("plugins.card.nothing")}</Text>}
        >
          <View role="list" class="gap-2">
            <Each of={consequences()} key={(item) => item.index}>
              {(item) => (
                <View testID={`plugins-card-consequence-${item().index}`} class="gap-1">
                  <Text class="text-sm text-foreground">{consequenceText(item().consequence)}</Text>
                  <If when={promptOf(item().consequence)}>
                    {(prompt) => (
                      <View
                        selectable
                        testID={`plugins-card-consequence-${item().index}-prompt`}
                        accessibilityLabel={t("plugins.card.prompt")}
                        class="rounded-md border border-border bg-muted px-3 py-2"
                      >
                        <Text class="text-sm text-foreground">{prompt()}</Text>
                      </View>
                    )}
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
        <If when={card().partial}>
          <Text class="text-sm text-muted-foreground">{t("plugins.card.partial")}</Text>
        </If>
      </View>
      <If when={card().choosesBots && card().blocked === undefined}>
        <View testID="plugins-card-bots" class="gap-2">
          <Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">{t("plugins.card.bots")}</Text>
          <If when={props.bots.length > 0} else={<Text class="text-sm text-muted-foreground">{t("plugins.card.noBots")}</Text>}>
            <Each of={props.bots} key={(bot) => bot.id}>
              {(bot) => (
                <Checkbox
                  testID={`plugins-card-bot-${bot().id}`}
                  label={bot().name}
                  accessibilityLabel={bot().name}
                  checked={props.review.bots.includes(bot().id)}
                  disabled={props.disabled}
                  onChange={(on) => props.onBotChange(bot().id, on)}
                />
              )}
            </Each>
          </If>
        </View>
      </If>
      <Collapsible
        testID="plugins-card-details"
        open={props.detailsOpen}
        trigger={
          <CollapsibleTrigger testID="plugins-card-details-toggle" open={props.detailsOpen} onOpenChange={props.onDetailsOpenChange}>
            {t("plugins.card.details")}
          </CollapsibleTrigger>
        }
      >
        <View class="gap-1 pt-1">
          <DetailLine
            testID="plugins-card-version"
            shown={true}
            text={card().previousVersion === undefined
              ? t("plugins.card.version", { version: card().version })
              : t("plugins.card.versionChange", { from: card().previousVersion ?? "", to: card().version })}
          />
          <DetailLine
            testID="plugins-card-hosts"
            shown={card().details.hosts.length > 0}
            text={t("plugins.card.hosts", { hosts: formatNames(card().details.hosts) })}
          />
          <DetailLine
            testID="plugins-card-skills"
            shown={card().details.skills.length > 0}
            text={t("plugins.card.skills", { skills: formatNames(card().details.skills) })}
          />
          <DetailLine
            testID="plugins-card-slots"
            shown={card().details.slots.length > 0}
            text={t("plugins.card.slots", { slots: formatNames(card().details.slots) })}
          />
        </View>
      </Collapsible>
      <If when={props.failure}>
        {(failure) => (
          <View testID="plugins-card-error" role="alert">
            <Text class="text-sm text-destructive">{failure()}</Text>
          </View>
        )}
      </If>
    </DialogBody>
  );
}

const CARD_TITLE = { install: "plugins.card.installTitle", update: "plugins.card.updateTitle", turnOn: "plugins.card.turnOnTitle" } as const;
const CARD_CONFIRM = { install: "plugins.card.install", update: "plugins.card.update", turnOn: "plugins.card.turnOn" } as const;

/**
 * Settings › Plugins (#3411): the installed plugins with their state and actions, the drafts conversations asked to
 * install (#3412), the plugins this app ships, and the writes no one could confirm. The owner reads the list, runs the
 * actions and keeps their state; the panel keeps none.
 */
export function PluginsPanel(props: PluginsPanelProps) {
  const loading = () => props.view === undefined && props.failure === null;
  const damaged = () => props.view?.state === "damaged";
  const disabled = () => props.running !== null || damaged();
  // While a dialog is open its refusal shows in the dialog, where the person is looking.
  const failure = () => (props.failure === null ? null : failureText(props.failure));
  const pageFailure = () => (props.review === null && props.removing === null ? failure() : null);
  return (
    <View testID="settings-plugins" class="gap-6">
      <PageIntro>
        <Button
          testID="plugins-install-folder"
          size="sm"
          loading={props.running?.action === "install" && props.running.target === ""}
          disabled={disabled() || props.view === undefined}
          onPress={props.onInstallFolder}
        >
          {t("plugins.installFolder")}
        </Button>
      </PageIntro>
      <If when={loading()}><Spinner label={t("plugins.loading")} /></If>
      <If when={damaged()}>
        <Alert testID="plugins-damaged" variant="destructive">
          <AlertTitle>{t("plugins.damaged")}</AlertTitle>
        </Alert>
      </If>
      <If when={pageFailure()}>
        {(text) => (
          <View testID="plugins-error" role="alert">
            <Text class="text-sm text-destructive">{text()}</Text>
          </View>
        )}
      </If>
      <If when={props.notice}>
        {(notice) => (
          <View testID="plugins-notice" role="status">
            <Text class="text-sm text-muted-foreground">{t(`plugins.${notice().outcome}`, { name: notice().name })}</Text>
          </View>
        )}
      </If>
      <If when={props.view}>
        {(view) => (
          <View class="gap-6">
            <If when={view().writes.length > 0}>
              <Section testID="plugins-writes" kind="bare" title={t("plugins.writes")}>
                <View role="list" accessibilityLabel={t("plugins.writes")} class={settingsLook.group}>
                  <Each of={view().writes} key={(write) => write.id}>
                    {(write) => (
                      <WriteRow
                        write={write()}
                        disabled={disabled()}
                        running={props.running}
                        onCheck={() => props.onCheckWrite(write())}
                        onDismiss={() => props.onDismissWrite(write())}
                      />
                    )}
                  </Each>
                </View>
              </Section>
            </If>
            <If when={view().drafts.length > 0}>
              <Section testID="plugins-drafts" kind="bare" title={t("plugins.drafts")}>
                <View role="list" accessibilityLabel={t("plugins.drafts")} class={settingsLook.group}>
                  <Each of={view().drafts} key={(draft) => draft.lineageId}>
                    {(draft) => (
                      <DraftRow
                        draft={draft()}
                        disabled={disabled()}
                        running={props.running}
                        onInstall={() => props.onInstallDraft(draft())}
                        onUpdate={() => props.onUpdateDraft(draft())}
                      />
                    )}
                  </Each>
                </View>
              </Section>
            </If>
            <Section testID="plugins-installed" kind="bare" title={t("plugins.installed")}>
              <If
                when={view().plugins.length > 0}
                else={
                  <View class={settingsLook.group}>
                    <View class={cn("flex-row items-center", settingsLook.row)}>
                      <Text class="flex-1 min-w-0 text-sm text-muted-foreground">{t("plugins.empty")}</Text>
                    </View>
                  </View>
                }
              >
                <View role="list" accessibilityLabel={t("plugins.installed")} class={settingsLook.group}>
                  <Each of={view().plugins} key={(plugin) => plugin.pluginId}>
                    {(plugin) => (
                      <PluginRow
                        plugin={plugin()}
                        bots={props.bots}
                        disabled={disabled()}
                        running={props.running}
                        onUpdate={() => props.onUpdate(plugin())}
                        onTurnOff={() => props.onTurnOff(plugin())}
                        onTurnOn={() => props.onTurnOn(plugin())}
                        onRemove={() => props.onRemove(plugin())}
                        onEnterKey={(key) => props.onEnterKey(plugin(), key)}
                        onRemoveKey={(key) => props.onRemoveKey(plugin(), key)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </Section>
            <If when={view().bundled.length > 0}>
              <Section testID="plugins-shipped" kind="bare" title={t("plugins.shipped")}>
                <View role="list" accessibilityLabel={t("plugins.shipped")} class={settingsLook.group}>
                  <Each of={view().bundled} key={(shipped) => shipped.name}>
                    {(shipped) => (
                      <View testID={`plugin-shipped-${shipped().name}`} class={cn("flex-row flex-wrap items-center", settingsLook.row)}>
                        <Text class="flex-1 min-w-40 text-sm font-medium text-foreground">{shipped().title}</Text>
                        <If
                          when={!shipped().installed}
                          else={<Text class="text-xs text-muted-foreground">{t("plugins.isInstalled")}</Text>}
                        >
                          <Button
                            testID={`plugin-shipped-${shipped().name}-install`}
                            size="sm"
                            variant="outline"
                            loading={props.running?.action === "install" && props.running.target === shipped().name}
                            disabled={disabled()}
                            accessibilityLabel={t("plugins.installNamed", { name: shipped().title })}
                            onPress={() => props.onInstallShipped(shipped().name)}
                          >
                            {t("plugins.install")}
                          </Button>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </Section>
            </If>
          </View>
        )}
      </If>
      <Dialog
        testID="plugins-card"
        open={props.review !== null}
        dismissible={props.running?.action !== "approve"}
        closeOnBackdropPress={false}
        onOpenChange={(open) => {
          if (!open && props.running?.action !== "approve") props.onCancelReview();
        }}
      >
        <If when={props.review}>
          {(review) => (
            <>
              <DialogHeader>
                <DialogTitle>{t(CARD_TITLE[review().purpose], { name: review().card.name })}</DialogTitle>
              </DialogHeader>
              <CardBody
                review={review()}
                bots={props.bots}
                disabled={props.running !== null}
                failure={failure()}
                detailsOpen={props.detailsOpen}
                onDetailsOpenChange={props.onDetailsOpenChange}
                onBotChange={props.onBotChange}
              />
              <DialogFooter>
                <Button testID="plugins-card-cancel" variant="outline" disabled={props.running?.action === "approve"} onPress={props.onCancelReview}>
                  {t("common.cancel")}
                </Button>
                <Button
                  testID="plugins-card-confirm"
                  loading={props.running?.action === "approve"}
                  disabled={props.running !== null || review().card.blocked !== undefined}
                  onPress={props.onApprove}
                >
                  {t(CARD_CONFIRM[review().purpose])}
                </Button>
              </DialogFooter>
            </>
          )}
        </If>
      </Dialog>
      <Dialog
        testID="plugins-remove-dialog"
        role="alertdialog"
        open={props.removing !== null}
        dismissible={props.running?.action !== "uninstall"}
        onOpenChange={(open) => {
          if (!open && props.running?.action !== "uninstall") props.onCancelRemove();
        }}
      >
        <If when={props.removing}>
          {(plugin) => (
            <>
              <DialogHeader>
                <DialogTitle>{t("plugins.removeTitle", { name: plugin().name })}</DialogTitle>
              </DialogHeader>
              <DialogBody class="gap-3">
                <Text class="text-sm text-muted-foreground">{t("plugins.removeBody")}</Text>
                <Checkbox
                  testID="plugins-remove-data"
                  label={t("plugins.removeData")}
                  accessibilityLabel={t("plugins.removeData")}
                  checked={props.deleteData}
                  disabled={props.running !== null}
                  onChange={props.onDeleteDataChange}
                />
                <If when={failure()}>
                  {(text) => (
                    <View testID="plugins-remove-error" role="alert">
                      <Text class="text-sm text-destructive">{text()}</Text>
                    </View>
                  )}
                </If>
              </DialogBody>
              <DialogFooter>
                <Button testID="plugins-remove-keep" variant="outline" disabled={props.running?.action === "uninstall"} onPress={props.onCancelRemove}>
                  {t("plugins.keep")}
                </Button>
                <Button
                  testID="plugins-remove-confirm"
                  variant="destructive"
                  loading={props.running?.action === "uninstall"}
                  disabled={props.running !== null}
                  onPress={props.onConfirmRemove}
                >
                  {t("plugins.removeConfirm")}
                </Button>
              </DialogFooter>
            </>
          )}
        </If>
      </Dialog>
    </View>
  );
}
