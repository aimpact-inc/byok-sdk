import { cleanup, effect, signal, Text, untracked, View, type ViewRef } from "nsh";
import { formatDate, formatNumber, t } from "../../i18n.ts";
import type {
  BotSubject, CardItem, CardSubject, ExtensionCardSubject, PluginInstallSubject, WatchSubject,
} from "../../../../src/host/conversation/view.ts";
import { BotAvatar } from "../../components/bot-avatar.tsx";
import {
  cancelCard, claimApprovalFocus, decideCard, hostReady,
} from "../../store.ts";
import { createCommand } from "../conversation/command.ts";
import {
  cardErrorText, cardTitle, conditionText, everyText, expiresText, lookText, phaseGlyph, phaseText, sourceText,
  windowText,
} from "./copy.ts";
import { Button, Card, Icon } from "../../ui/index.ts";

/**
 * A confirmation card in the transcript (DESIGN.md §26, ADR-058 D2, ADR-059 D9): everything the card would run, in
 * words, then the Bot's own note, the card's phase, and Decline / Confirm while it waits, Stop while it runs. No
 * explanatory or reassuring lines and no raw drafts or errors (owner 2026-12-11).
 * The Host's `confirmed` is the one authority of the owner's yes: these buttons are the only way to give it.
 */
export function ConfirmCard(props: { item: () => CardItem }) {
  const item = props.item;
  const testID = () => `conv-card-${item().id}`;
  const command = createCommand(cardErrorText);
  const pressed = signal<"confirm" | "always" | "reject" | "stop" | null>(null);
  const run = (which: "confirm" | "always" | "reject" | "stop", work: () => Promise<unknown>) => {
    pressed.set(which);
    void command.run(work).finally(() => pressed.set(null));
  };
  const pending = () => item().phase === "pending";
  const stoppable = () => item().phase === "starting" || item().phase === "running";
  /** Unknown actions have no registered sanitized preview and cannot be confirmed (#3217). */
  const confirmable = () => {
    const subject = item().subject;
    return subject.kind !== "unknown" && !(subject.kind === "plugin_install" && subject.gone === true);
  };
  /** Positive allowlist: standing rules never auto-confirm extension, unknown, bot, rule proposal, or remote setup cards (#3214, #3217). */
  const ruleable = () => item().subject.kind === "watch" || item().subject.kind === "secret";

  let declineButton: ViewRef | undefined;
  cleanup(() => {
    declineButton = undefined;
  });
  // Decline takes the focus once per card, so a held Return can only decline (DESIGN.md §19).
  effect(() => {
    const id = item().id;
    if (!pending()) return;
    untracked(() => {
      if (claimApprovalFocus(`card:${id}`)) declineButton?.focus();
    });
  });

  return (
    <Card size="sm" testID={testID()} class="max-w-xl gap-2.5">
      <View role="group" accessibilityLabel={cardTitle(item().subject)} class="gap-2.5">
        <View class="flex-row items-center gap-2">
          <View accessibilityElementsHidden class="w-4 items-center">
            <Text class={`text-sm font-bold ${pending() ? "text-warning" : "text-muted-foreground"}`}>{phaseGlyph(item())}</Text>
          </View>
          <Text testID={`${testID()}-title`} role="header" accessibilityLevel={2} class="flex-1 min-w-0 text-sm font-semibold text-foreground">
            {cardTitle(item().subject)}
          </Text>
        </View>
        <Subject subject={item().subject} pending={pending()} testID={testID()} />
        <If when={item().summary.trim() !== ""}>
          <View testID={`${testID()}-note`} class="border-l-2 border-border pl-3">
            <Text class="text-sm text-foreground">{item().summary}</Text>
          </View>
        </If>
        <View accessibilityLiveRegion="polite" class="gap-0.5">
          <Text testID={`${testID()}-phase`} class="text-xs text-muted-foreground">
            {`${phaseGlyph(item())} ${phaseText(item())}`}
          </Text>
          <If when={lookText(item())}>
            {(text) => <Text testID={`${testID()}-look`} class="text-xs text-muted-foreground">{text()}</Text>}
          </If>
          <If when={pending()}>
            <Text testID={`${testID()}-expires`} class="text-xs text-muted-foreground">{expiresText(item().expiresAt)}</Text>
          </If>
        </View>
        <If when={command.error()}>
          {(message) => (
            <View testID={`${testID()}-error`} role="alert">
              <Text class="text-xs text-destructive">{message()}</Text>
            </View>
          )}
        </If>
        <If when={pending()}>
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <Button
              testID={`${testID()}-reject`}
              variant="secondary"
              loading={pressed() === "reject"}
              disabled={pressed() !== null || !hostReady()}
              ref={(node) => {
                declineButton = node;
              }}
              onPress={() => run("reject", () => decideCard(item().id, "rejected"))}
            >
              {t("effects.card.decline")}
            </Button>
            <If when={ruleable()}>
              <Button
                testID={`${testID()}-always`}
                variant="outline"
                loading={pressed() === "always"}
                disabled={pressed() !== null || !hostReady()}
                onPress={() => run("always", () => decideCard(item().id, "confirmed", true))}
              >
                {t("effects.card.always")}
              </Button>
            </If>
            <If when={confirmable()}>
              <Button
                testID={`${testID()}-confirm`}
                loading={pressed() === "confirm"}
                disabled={pressed() !== null || !hostReady()}
                onPress={() => run("confirm", () => decideCard(item().id, "confirmed"))}
              >
                {t(item().subject.kind === "bot" ? "effects.card.create" : item().subject.kind === "plugin_install" ? "effects.card.install" : "effects.card.confirm")}
              </Button>
            </If>
          </View>
        </If>
        <If when={stoppable()}>
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <Button
              testID={`${testID()}-stop`}
              variant="outline"
              size="sm"
              loading={pressed() === "stop"}
              disabled={pressed() !== null || !hostReady()}
              onPress={() => run("stop", () => cancelCard(item().id))}
            >
              {t("effects.card.stop")}
            </Button>
          </View>
        </If>
      </View>
    </Card>
  );
}

/** The subject in words: what the card would do, from the Host's parsed draft. */
function Subject(props: { subject: CardSubject; pending: boolean; testID: string }) {
  return (
    <View testID={`${props.testID}-subject`} class="gap-2">
      <If when={props.subject.kind === "watch" ? props.subject : undefined}>
        {(subject) => <WatchFacts subject={subject()} testID={props.testID} />}
      </If>
      <If when={props.subject.kind === "bot" ? props.subject : undefined}>
        {(subject) => <BotFacts subject={subject()} testID={props.testID} />}
      </If>
      <If when={props.subject.kind === "plugin_install" ? props.subject : undefined}>
        {(subject) => <PluginInstallFacts subject={subject()} pending={props.pending} testID={props.testID} />}
      </If>
      <If when={props.subject.kind === "rule_proposal" ? props.subject : undefined}>
        {(subject) => (
          <View testID={`${props.testID}-rule`} class="gap-1.5">
            <View class="flex-row items-center gap-2">
              <Icon name="shield" class="size-3.5 text-muted-foreground" />
              <Text class="text-sm font-medium text-foreground">{subject().action}</Text>
            </View>
            <Text class="text-sm text-foreground">{subject().reason}</Text>
          </View>
        )}
      </If>
      <If when={props.subject.kind === "remote_setup" ? props.subject : undefined}>
        {(subject) => (
          <View testID={`${props.testID}-remote-setup`} class="flex-row items-center gap-2">
            <Icon name="link-2" class="size-3.5 text-muted-foreground" />
            <Text class="text-sm font-medium text-foreground">
              {subject().provider === undefined
                ? t(`effects.remoteSetup.operation.${subject().operation}`)
                : `${t(`effects.remoteSetup.operation.${subject().operation}`)} · ${t(`mobileRemote.provider.${subject().provider}`)}`}
            </Text>
          </View>
        )}
      </If>
      <If when={props.subject.kind === "secret" ? props.subject : undefined}>
        {(subject) => <Text class="text-sm text-foreground">{subject().name}</Text>}
      </If>
      <If when={props.subject.kind === "extension" ? props.subject : undefined}>
        {(subject) => <ExtensionFacts subject={subject()} testID={props.testID} />}
      </If>
      <If when={props.subject.kind === "unknown" ? props.subject : undefined}>
        {(subject) => (
          <View testID={`${props.testID}-unknown`} class="gap-1">
            <Text class="text-xs text-muted-foreground">{t("effects.card.unknownNotice", { action: subject().action })}</Text>
          </View>
        )}
      </If>
    </View>
  );
}

function FactRows(props: { facts: readonly (readonly [string, string])[] }) {
  return (
    <View class="gap-1">
      <Each of={props.facts} key="index">
        {(fact) => (
          <View class="flex-row gap-3" accessible accessibilityLabel={t("common.fact", { label: fact()[0], value: fact()[1] })}>
            <Text class="text-xs basis-1/3 min-w-0 text-muted-foreground">{fact()[0]}</Text>
            <Text class="text-xs flex-1 min-w-0 text-foreground">{fact()[1]}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** A Host-sanitized extension confirmation card (#3217): target, risk, pinned report revision, fields, and result summary. */
function ExtensionFacts(props: { subject: ExtensionCardSubject; testID: string }) {
  const facts = () => {
    const rows: Array<readonly [string, string]> = [
      [t("effects.extension.label.target"), props.subject.target],
      [t("effects.extension.label.risk"), t(`effects.extension.risk.${props.subject.risk}`)],
    ];
    if (props.subject.report !== undefined) {
      rows.push([
        t("effects.extension.label.report"),
        t("effects.extension.reportValue", { reportId: props.subject.report.reportId, rev: String(props.subject.report.rev) }),
      ]);
    }
    for (const field of props.subject.fields) {
      rows.push([field.label, field.value]);
    }
    return rows;
  };
  return (
    <View testID={`${props.testID}-extension`} class="gap-2">
      <FactRows facts={facts()} />
      <If when={props.subject.resultSummary}>
        {(summary) => (
          <Text testID={`${props.testID}-extension-result`} class="text-xs text-muted-foreground">
            {summary()}
          </Text>
        )}
      </If>
    </View>
  );
}

function PluginInstallFacts(props: { subject: PluginInstallSubject; pending: boolean; testID: string }) {
  const present = () => (props.subject.gone ? undefined : props.subject);
  const facts = (subject: Exclude<PluginInstallSubject, { gone: true }>) => {
    const sep = t("effects.bot.listSeparator"), none = t("effects.bot.none");
    return [
      [t("effects.bot.label.skills"), subject.skills.length ? subject.skills.join(sep) : none],
      [t("effects.plugin.label.servers"), subject.servers.length ? subject.servers.map((s) => `${s.name} (${s.host})`).join(sep) : none],
    ] as const;
  };
  return (
    <View testID={`${props.testID}-plugin`} class="gap-2.5">
      <If when={props.pending && props.subject.gone === true}>
        <Text testID={`${props.testID}-plugin-gone`} class="text-xs text-muted-foreground">{t("effects.plugin.gone")}</Text>
      </If>
      <If when={present()}>
        {(subject) => (
          <View class="gap-2.5">
            <View class="gap-0.5">
              <Text testID={`${props.testID}-plugin-name`} class="text-sm font-semibold text-foreground">{subject().name}</Text>
              <If when={subject().version}>
                {(version) => <Text testID={`${props.testID}-plugin-version`} class="text-xs text-muted-foreground">{version()}</Text>}
              </If>
            </View>
            <FactRows facts={facts(subject())} />
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * A proposed new Bot (#3021): who it is in its own words, then the AI, tools and skills it gets and whether it acts on
 * its own, in plain words. Creating it is the owner's Create press; the Bot can be archived afterwards.
 */
function BotFacts(props: { subject: BotSubject; testID: string }) {
  const list = (items: BotSubject["tools"]) => (items.length ? items.map((entry) => entry.label).join(t("effects.bot.listSeparator")) : t("effects.bot.none"));
  const facts = () => ([
    [t("effects.bot.label.ai"), props.subject.model.label],
    [t("effects.bot.label.tools"), list(props.subject.tools)],
    [t("effects.bot.label.skills"), list(props.subject.skills)],
    [t("autonomy.label"), t(props.subject.autonomy === "auto" ? "effects.bot.autonomy.auto" : "effects.bot.autonomy.observe")],
  ] as const);
  return (
    <View testID={`${props.testID}-bot`} class="gap-2.5">
      <View class="flex-row items-center gap-3">
        <BotAvatar bot={{ name: props.subject.name }} />
        <View class="flex-1 min-w-0 gap-0.5">
          <Text testID={`${props.testID}-bot-name`} class="text-sm font-semibold text-foreground">{props.subject.name}</Text>
          <Text class="text-xs text-muted-foreground">{props.subject.role}</Text>
        </View>
      </View>
      <Text testID={`${props.testID}-bot-persona`} class="text-sm text-foreground">{props.subject.persona}</Text>
      <FactRows facts={facts()} />
    </View>
  );
}

/** A watch change (ADR-059 D9): its configuration, and for a create or update the dry run and a warning when it would use most of a free allowance. */
function WatchFacts(props: { subject: WatchSubject; testID: string }) {
  const facts = () => ([
    [t("effects.watch.label.title"), props.subject.config.title],
    [t("effects.watch.label.source"), sourceText(props.subject)],
    [t("effects.watch.label.condition"), conditionText(props.subject)],
    [t("effects.watch.label.checks"), everyText(props.subject)],
    [t("effects.watch.label.when"), windowText(props.subject)],
    [t("effects.watch.label.sustain"), formatNumber(props.subject.config.sustain)],
    [t("effects.watch.label.cooldown"), props.subject.config.cooldown],
  ] as const).filter((fact): fact is readonly [string, string] => fact[1] !== undefined);
  return (
    <View testID={`${props.testID}-watch`} class="gap-2">
      <FactRows facts={facts()} />
      <If when={props.subject.preview && "value" in props.subject.preview ? props.subject.preview : undefined}>
        {(preview) => (
          <View class="gap-1">
            <Text class="text-xs text-foreground">
              {t("effects.watch.now", { value: formatNumber(preview().value), at: formatDate(preview().asOf) })}
            </Text>
            <Text class="text-xs text-foreground">{t(preview().satisfied ? "effects.watch.holdsNow" : "effects.watch.notNow")}</Text>
            <If when={preview().nextCheckAt}>
              {(next) => <Text class="text-xs text-muted-foreground">{t("watch.nextCheck", { at: formatDate(next()) })}</Text>}
            </If>
            <If when={preview().usage.warn}>
              <Text class="text-xs text-warning">{t("watch.usage.warn")}</Text>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
