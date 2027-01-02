import { formatNumber, t } from "../../i18n.ts";
import { effect, signal, Text, View } from "nsh";
import { AGENT_SIGN_IN_ORIGINS, type AgentAccountView, type AgentBrainAccounts, type SignInView } from "../../../../src/bridge/domains/agents.ts";
import type { ProviderModelView } from "../../../../src/bridge/domains/settings.ts";
import type { BrainView } from "../../../../src/host/settings/types.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import { agentsView, changeAgentAccount, openSettings, providersView, refreshUsage, signInAgent } from "../../store.ts";
import { AGENT_INSTALL_PAGES } from "./agentInstall.ts";
import {
  DefaultBadge, DefaultMenuItem, defaultModelOf, isDefaultAgent, modelFacts, ModelMenuItems, ModelRow, modelsOfAgent, NoteEditor,
  ResumeButton, withEnabled, type ProvidersEditor,
} from "./ProvidersSection.tsx";
import { AgentUsage, planOf } from "./UsagePlan.tsx";
import {
  brainDisplayName,
  brainOutcomeText,
  brainStatus,
  brainStatusNeedsAttention,
  type BrainStatusMeta,
} from "./runtimeStatus.ts";
import { Row, SettingsGroup } from "./SettingsLayout.tsx";
import { ImportProviders } from "./ImportProviders.tsx";
import {
  Avatar, Badge, Button, DropdownMenu, DropdownMenuItem, Empty, EmptyHeader, EmptyTitle, Icon, Input, QrCode, showAlertDialog, Switch,
} from "../../ui/index.ts";

export interface AgentsPanelProps {
  editor: ProvidersEditor;
  /** The last device read's brains; undefined before the first read, so only the API keys row shows. */
  brains: readonly BrainView[] | undefined;
  /** Runs the `checkAuth` read, as the page's own Check again does; also once a sign-in ends. */
  onCheckAgain: () => void;
  checking: boolean;
  checkDisabled: boolean;
}

const ACTIVE: ReadonlySet<SignInView["phase"]> = new Set(["starting", "waiting", "verifying"]);

/** The Host's accounts of `brain`; undefined without the agents domain. */
function accountsOf(brain: string): AgentBrainAccounts | undefined {
  return agentsView()?.brains.find((entry) => entry.brain === brain);
}

/** The sign-in the Host runs or last ran for `brain` (account `null`, the AI's own); null without the agents domain. */
function signInOf(brain: string): SignInView | null {
  return accountsOf(brain)?.accounts[0]?.signIn ?? null;
}

const running = (signIn: SignInView | null | undefined): SignInView | null =>
  signIn !== null && signIn !== undefined && ACTIVE.has(signIn.phase) ? signIn : null;

/** Whether the app can sign in to `brain` by itself: the Host lists it. */
function canSignIn(brain: string): boolean {
  return agentsView()?.brains.some((entry) => entry.brain === brain) === true;
}

/** The row's one line: what the person can do with this AI now, in plain words (owner 2026-12-07). */
function statusLine(brain: BrainView, status: BrainStatusMeta, signIn: SignInView | null): string {
  const agent = brainDisplayName(brain.id);
  if (signIn !== null && ACTIVE.has(signIn.phase)) {
    return signIn.phase === "verifying" ? t("agents.row.verifying") : t("agents.row.signingIn");
  }
  if (signIn?.phase === "failed") return t(`agents.row.failed.${signIn.error ?? "exited"}`);
  if (brain.outcome === "not-found") return t("agents.row.notInstalled");
  if (brain.outcome === "timeout") return t("agents.signIn.timedOut");
  if (brainStatusNeedsAttention(status)) {
    switch (status.key) {
      case "signed-out":
        return t("agents.row.signedOut");
      case "needs-update":
        return t("agents.row.needsUpdate");
      case "version-blocked":
        return t("agents.notice.blockedDetail", { agent });
      default:
        return brainOutcomeText(brain);
    }
  }
  if (brain.authPresent === true) return t("agents.row.ready");
  return t("agents.signIn.notChecked", { agent });
}

/**
 * A sign-in in progress (P-Accounts board): the AI's own login program opened the browser; for when it did not, the
 * link as a QR code for a phone, the one-time code, the link itself, and where the program asks for it, a field for the
 * code the browser shows.
 */
function SignInPanel(props: { signIn: SignInView; testPrefix: string }) {
  const id = () => props.signIn.brain;
  const opened = signal<boolean | null>(null);
  const code = signal("");
  const sending = signal(false);
  const open = async (url: string) => opened.set(await openAllowedExternalUrl(url, AGENT_SIGN_IN_ORIGINS[id()] ?? []));
  const submit = async () => {
    if (code().trim() === "" || sending()) return;
    sending.set(true);
    try {
      await signInAgent({ sessionId: props.signIn.sessionId, code: code() });
      code.set("");
    } finally {
      sending.set(false);
    }
  };
  return (
    <View testID={`${props.testPrefix}-signin`} class="flex-row flex-wrap items-start gap-4 pb-3 pl-11">
      <If when={props.signIn.url}>
        {(url) => (
          <View class="items-center gap-1.5">
            <QrCode testID={`${props.testPrefix}-signin-qr`} text={url()} moduleSize={3} accessibilityLabel={t("connect.auth.qr")} />
          </View>
        )}
      </If>
      <View class="flex-1 min-w-56 gap-2.5">
        <If when={props.signIn.url} else={<Text class="text-sm text-muted-foreground">{t("agents.signInPanel.starting")}</Text>}>
          {() => (
            <View class="gap-2.5">
              <If when={props.signIn.userCode}>
                {(userCode) => (
                  <View selectable>
                    <Text testID={`${props.testPrefix}-signin-code`} class="text-2xl font-mono font-semibold text-foreground">{userCode()}</Text>
                  </View>
                )}
              </If>
              <If when={opened() === false}>
                <Text role="alert" class="text-xs text-destructive">{t("connect.auth.openFailed")}</Text>
              </If>
            </View>
          )}
        </If>
        <View class="flex-row flex-wrap gap-2">
          <If when={props.signIn.url}>
            {(url) => (
              <Button testID={`${props.testPrefix}-signin-open`} size="sm" onPress={() => void open(url())}>
                <Icon name="external-link" />
                {t("connect.auth.open")}
              </Button>
            )}
          </If>
          <Button
            testID={`${props.testPrefix}-signin-cancel`}
            variant="ghost"
            size="sm"
            onPress={() => void signInAgent({ cancel: props.signIn.sessionId })}
          >
            {t("common.cancel")}
          </Button>
        </View>
        <If when={props.signIn.needsCode === true && props.signIn.phase === "waiting"}>
          <View class="gap-1.5">
            <View class="flex-row items-center gap-2">
              <View class="flex-1 min-w-40">
                <Input
                  testID={`${props.testPrefix}-signin-input`}
                  autoCorrect={false}
                  size="sm"
                  placeholder={t("agents.signInPanel.pastePlaceholder")}
                  accessibilityLabel={t("agents.signInPanel.pastePlaceholder")}
                  value={code()}
                  onChange={(e) => code.set(e.value)}
                  onSubmit={() => void submit()}
                />
              </View>
              <Button
                testID={`${props.testPrefix}-signin-submit`}
                size="sm"
                variant="outline"
                loading={sending()}
                disabled={code().trim() === ""}
                onPress={() => void submit()}
              >
                {t("agents.signInPanel.submit")}
              </Button>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

/** The models an AI's switch last turned off, so that turning it on again leaves off the ones the owner had off before. */
const turnedOff = new Map<string, readonly string[]>();

/** The row's line: what the person can do with this AI now, then, for one that is ready, what it is for or how many of its models are on. */
function rowLine(brain: BrainView, status: BrainStatusMeta, signIn: SignInView | null, models: readonly ProviderModelView[]): string {
  const ready = brain.id === "pi" ? [] : [statusLine(brain, status, signIn)];
  if (brain.id !== "pi" && (status.key !== "signed-in" || signIn !== null && (ACTIVE.has(signIn.phase) || signIn.phase === "failed"))) return ready.join("");
  if (models.length === 1) return [...ready, ...modelFacts(models[0]!)].join(" · ");
  const workers = models.filter((model) => model.executor);
  const on = workers.filter((model) => model.effective.enabled).length;
  if (workers.length > 1 && (brain.id === "pi" || on > 0 && on < workers.length)) {
    return [...ready, t("agents.row.modelsOn", { on: formatNumber(on), all: formatNumber(workers.length) })].join(" · ");
  }
  return ready.join("");
}

interface AgentRowProps extends Pick<AgentsPanelProps, "onCheckAgain" | "checking" | "checkDisabled"> {
  brain: BrainView;
  editor: ProvidersEditor;
}

/**
 * One AI, one row: its name with the Default and plan badges, what the person can do now, its quota, the one button that
 * it needs (Sign in, Install or Check again) or, once it is ready, the switch that lets the Bots use it, then its ⋯ menu.
 * A chevron opens its models and its other accounts, when it has more than one.
 */
function AgentRow(props: AgentRowProps) {
  const id = () => props.brain.id;
  const isPi = () => id() === "pi";
  const agent = () => brainDisplayName(id());
  const status = () => brainStatus(props.brain);
  const signIn = () => signInOf(id());
  const active = () => running(signIn());
  const starting = signal(false);
  const start = async () => {
    starting.set(true);
    try {
      await signInAgent({ start: id() });
    } finally {
      starting.set(false);
    }
  };
  // A sign-in that ends signed in reads the brains again, so the row turns ready by itself.
  let lastPhase: SignInView["phase"] | null = null;
  effect(() => {
    const phase = signIn()?.phase ?? null;
    if (phase === "signedIn" && lastPhase !== null && lastPhase !== "signedIn") props.onCheckAgain();
    lastPhase = phase;
  });
  // The one button the row shows: install, sign in where the app can, else check again; a signed-in AI shows none, and its
  // switch account and check again sit in its ⋯ menu.
  const action = () => {
    if (active() !== null || isPi()) return null;
    if (props.brain.outcome === "not-found") return "install";
    if (status().key === "signed-in") return null;
    return props.brain.outcome === "available" && props.brain.authPresent !== true && canSignIn(id()) ? "signIn" : "check";
  };
  const canSwitch = () => !isPi() && active() === null && props.brain.outcome === "available" && canSignIn(id()) && props.brain.authPresent === true;
  const checkAgain = () => {
    props.onCheckAgain();
    void refreshUsage(id()).catch(() => undefined);
  };

  const models = () => {
    const view = providersView();
    return view ? modelsOfAgent(view, id()) : [];
  };
  const only = () => (models().length === 1 ? models()[0] : undefined);
  const workers = () => models().filter((model) => model.executor);
  // An AI that cannot run now has its button; the switch and the default are for one that can.
  const canRun = () => isPi() || props.brain.outcome === "available" && props.brain.authPresent !== false && status().key !== "version-blocked";
  // The switch lets an AI take work, so one that can only talk has none.
  const usable = () => canRun() && workers().length > 0;
  const on = () => workers().some((model) => model.effective.enabled);
  const toggle = async (next: boolean) => {
    const enabled = workers().filter((model) => model.effective.enabled).map((model) => model.id);
    const all = workers().map((model) => model.id);
    const before = turnedOff.get(id())?.filter((model) => all.includes(model)) ?? [];
    const ids = next ? (before.length > 0 ? before : all) : enabled;
    const agentId = id();
    // Only a saved change moves the memory: a failed one leaves the switch where it was, and trying again does the same.
    if (!(await props.editor.save((view) => withEnabled(view, ids, next)))) return;
    if (next) turnedOff.delete(agentId);
    else turnedOff.set(agentId, enabled);
  };
  const isDefault = () => {
    const view = providersView();
    return view != null && isDefaultAgent(view, id());
  };
  const defaultModel = () => {
    const view = providersView();
    return view && canRun() ? defaultModelOf(view, id()) : undefined;
  };

  const noting = signal(false);
  const opened = signal(false);
  const otherAccounts = () => (accountsOf(id())?.multiple === true && props.brain.outcome === "available" ? accountsOf(id()) : undefined);
  const hasMore = () => models().length > 1 || otherAccounts() !== undefined;
  // A sign-in of another account that runs, or that failed, stays in sight.
  const accountBusy = () => {
    const entry = otherAccounts();
    return entry !== undefined && (running(entry.adding) !== null || entry.adding?.phase === "failed"
      || entry.accounts.some((account) => account.accountId !== null && running(account.signIn) !== null));
  };
  const open = () => hasMore() && (opened() || accountBusy());
  return (
    <View testID={`settings-agent-${id()}`} class="border-t border-border first:border-t-0">
      <Row>
        <View class="flex-1 min-w-48 flex-row items-center gap-3">
          <Avatar name={agent()} />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-foreground">{agent()}</Text>
              <If when={isDefault()}><DefaultBadge testID={`settings-agent-${id()}-default`} /></If>
              <If when={planOf(id())}>
                {(plan) => <Badge testID={`settings-agent-${id()}-plan`} variant="secondary" accessibilityLabel={plan()}>{plan()}</Badge>}
              </If>
            </View>
            <If when={rowLine(props.brain, status(), signIn(), models())}>
              {(line) => (
                <View testID={`settings-agent-${id()}-line`}>
                  <Text class="text-xs text-muted-foreground">{line()}</Text>
                </View>
              )}
            </If>
          </View>
        </View>
        <AgentUsage brainId={id()} />
        <View class="flex-row items-center gap-2">
          <If when={!isPi() && status().key !== "signed-in"}>
            <Badge testID={`settings-agent-${id()}-status`} variant={status().variant} accessibilityLabel={status().label}>
              {status().symbol}
              {status().label}
            </Badge>
          </If>
          <If when={action() === "signIn"}>
            <Button testID={`settings-agent-${id()}-sign-in`} size="sm" loading={starting()} onPress={() => void start()}>
              {t("agents.signInButton")}
            </Button>
          </If>
          <If when={action() === "install"}><InstallButton brain={id()} /></If>
          <If when={action() === "check"}>
            <Button
              testID={`settings-agent-${id()}-check-again`}
              size="sm"
              variant="outline"
              loading={props.checking}
              disabled={props.checkDisabled}
              onPress={props.onCheckAgain}
            >
              {t("common.checkAgain")}
            </Button>
          </If>
          <If when={only()}>{(model) => <ResumeButton model={model()} editor={props.editor} />}</If>
          <If when={usable()}>
            <Switch
              testID={`settings-agent-${id()}-enabled`}
              checked={on()}
              disabled={props.editor.saving()}
              accessibilityLabel={t("providers.useLabel", { name: agent() })}
              onChange={(next) => void toggle(next)}
            />
          </If>
          <If when={usable() || defaultModel() !== undefined || action() === null || action() === "signIn"}>
            <DropdownMenu
              testID={`settings-agent-${id()}-menu`}
              align="end"
              trigger={
                <Button variant="ghost" testID={`settings-agent-${id()}-more`} size="icon-sm" accessibilityLabel={t("agents.moreFor", { agent: agent() })}>
                  <Icon name="ellipsis" />
                </Button>
              }
            >
              <If when={defaultModel()}>
                {(model) => (
                  <DefaultMenuItem testID={`settings-agent-${id()}-make-default`} model={model()} checked={isDefault()} editor={props.editor} />
                )}
              </If>
              <If when={usable() ? only() : undefined}>
                {(model) => <ModelMenuItems model={model()} editor={props.editor} onNote={() => noting.set(true)} />}
              </If>
              <If when={canSwitch()}>
                <DropdownMenuItem testID={`settings-agent-${id()}-sign-in`} icon="user-round" onSelect={() => void start()}>
                  {t("agents.switchAccount")}
                </DropdownMenuItem>
              </If>
              <If when={!isPi() && action() !== "check"}>
                <DropdownMenuItem testID={`settings-agent-${id()}-check-again`} icon="refresh-cw" disabled={props.checkDisabled} onSelect={checkAgain}>
                  {t("common.checkAgain")}
                </DropdownMenuItem>
              </If>
              <If when={isPi()}>
                <DropdownMenuItem testID="settings-agent-pi-keys" icon="key-round" onSelect={() => openSettings("agents/pi")}>
                  {t("settings.page.agents/pi")}
                </DropdownMenuItem>
              </If>
            </DropdownMenu>
          </If>
          <If when={hasMore()}>
            <Button
              testID={`settings-agent-${id()}-open`}
              variant="ghost"
              size="icon-sm"
              expanded={open()}
              accessibilityLabel={t("plugins.show", { name: agent() })}
              onPress={() => opened.set(!open())}
            >
              <Icon name={open() ? "chevron-down" : "chevron-right"} />
            </Button>
          </If>
        </View>
      </Row>
      <If when={noting() ? only() : undefined}>
        {(model) => <View class="pl-11"><NoteEditor model={model()} editor={props.editor} onClose={() => noting.set(false)} /></View>}
      </If>
      <If when={active()}>{(current) => <SignInPanel signIn={current()} testPrefix={`settings-agent-${id()}`} />}</If>
      <If when={open()}>
        <View testID={`settings-agent-${id()}-details`}>
          <If when={models().length > 1}>
            <View class="pb-2 pl-11">
              <Each of={models()} key={(model) => model.id}>
                {(model) => (
                  <ModelRow model={model()} isDefault={providersView()?.configuration.coordinator === model().id} editor={props.editor} />
                )}
              </Each>
            </View>
          </If>
          <If when={otherAccounts()}>{(entry) => <OtherAccounts entry={entry()} />}</If>
        </View>
      </If>
    </View>
  );
}

/** Opens the AI's own install page in the browser; nothing for an AI whose page the app does not know. */
function InstallButton(props: { brain: string }) {
  const page = () => (Object.hasOwn(AGENT_INSTALL_PAGES, props.brain) ? AGENT_INSTALL_PAGES[props.brain] : undefined);
  const failed = signal(false);
  return (
    <If when={page()}>
      {(url) => (
        <View class="flex-row items-center gap-2">
          <If when={failed()}><Text role="alert" class="text-xs text-destructive">{t("connect.auth.openFailed")}</Text></If>
          <Button
            testID={`settings-agent-${props.brain}-install`}
            variant="outline"
            size="sm"
            onPress={() => void openAllowedExternalUrl(url(), [new URL(url()).origin]).then((opened) => failed.set(!opened))}
          >
            {t("agents.install")}
          </Button>
        </View>
      )}
    </If>
  );
}

/** The AIs this computer does not have, folded under their count: each its name and Install, and one Check again for all. */
function MissingAgents(props: { brains: readonly BrainView[] } & Pick<AgentsPanelProps, "onCheckAgain" | "checking" | "checkDisabled">) {
  const open = signal(false);
  return (
    <View testID="settings-agents-missing" class="border-t border-border first:border-t-0">
      <View class="min-h-12 flex-row items-center gap-2">
        <Button
          testID="settings-agents-missing-open"
          variant="ghost"
          size="sm"
          class="-ml-2"
          expanded={open()}
          onPress={() => open.update((value) => !value)}
        >
          <Icon name={open() ? "chevron-down" : "chevron-right"} />
          {t("agents.missing", { count: formatNumber(props.brains.length) })}
        </Button>
        <View class="flex-1" />
        <If when={open()}>
          <Button
            testID="settings-agents-missing-check-again"
            variant="ghost"
            size="sm"
            loading={props.checking}
            disabled={props.checkDisabled}
            onPress={props.onCheckAgain}
          >
            {t("common.checkAgain")}
          </Button>
        </If>
      </View>
      <If when={open()}>
        <Each of={props.brains} key={(brain) => brain.id}>
          {(brain) => (
            <View testID={`settings-agent-${brain().id}`} class="min-h-12 flex-row items-center gap-3 border-t border-border py-2">
              <View class="opacity-50"><Avatar name={brainDisplayName(brain().id)} /></View>
              <Text class="flex-1 text-sm text-muted-foreground">{brainDisplayName(brain().id)}</Text>
              <InstallButton brain={brain().id} />
            </View>
          )}
        </Each>
      </If>
    </View>
  );
}

/** An AI's other accounts (#2885): one row each, then "add another account" with its sign-in. */
function OtherAccounts(props: { entry: AgentBrainAccounts }) {
  const id = () => props.entry.brain;
  const others = () => props.entry.accounts.filter((account) => account.accountId !== null);
  const adding = () => running(props.entry.adding);
  const addFailed = () => (props.entry.adding?.phase === "failed" ? props.entry.adding : null);
  const starting = signal(false);
  const add = async () => {
    starting.set(true);
    try {
      await signInAgent({ add: id() });
    } finally {
      starting.set(false);
    }
  };
  return (
    <View testID={`settings-agent-${id()}-accounts`} class="pb-3 pl-11 gap-1">
      <Each of={others()} key={(account) => account.accountId!}>
        {(account) => <AccountRow brain={id()} account={account()} number={others().indexOf(account()) + 2} />}
      </Each>
      <If when={adding()} else={
        <View class="flex-row flex-wrap items-center gap-3 pt-1">
          <Button testID={`settings-agent-${id()}-add`} variant="ghost" size="sm" loading={starting()} onPress={() => void add()}>
            <Icon name="plus" />
            {t("agents.account.add")}
          </Button>
          <If when={addFailed()}>
            {(failed) => (
              <Text testID={`settings-agent-${id()}-add-failed`} role="alert" class="text-xs text-destructive">
                {t(`agents.row.failed.${failed().error ?? "exited"}`)}
              </Text>
            )}
          </If>
        </View>
      }>
        {(current) => (
          <View class="gap-1 pt-1">
            <Text class="text-xs text-muted-foreground">{t("agents.account.adding")}</Text>
            <View class="-ml-11">
              <SignInPanel signIn={current()} testPrefix={`settings-agent-${id()}-add`} />
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

/** One other account of an AI: its name and email, paused or not, and a menu to sign in again, rename, pause or remove. */
function AccountRow(props: { brain: string; account: AgentAccountView; number: number }) {
  const accountId = () => props.account.accountId!;
  const prefix = () => `settings-agent-${props.brain}-account-${props.number}`;
  const name = () => props.account.label || t("agents.account.unnamed", { n: String(props.number) });
  const active = () => running(props.account.signIn);
  const editing = signal(false);
  const draft = signal("");
  const line = () => {
    const signIn = props.account.signIn;
    if (active() !== null) return signIn?.phase === "verifying" ? t("agents.row.verifying") : t("agents.row.signingIn");
    if (signIn?.phase === "failed") return t(`agents.row.failed.${signIn.error ?? "exited"}`);
    if (props.account.paused) return t("agents.account.pausedLine");
    return t("agents.row.ready");
  };
  const saveName = async () => {
    await changeAgentAccount(props.brain, accountId(), { label: draft() });
    editing.set(false);
  };
  const remove = async () => {
    const answer = await showAlertDialog({
      title: t("agents.account.confirmRemove", { name: name() }),
      actions: [
        { label: t("common.cancel"), role: "cancel", id: "cancel" },
        { label: t("agents.account.remove"), role: "destructive", id: "remove" },
      ],
      closeOnEscape: true,
    });
    if (answer.action === "remove") await changeAgentAccount(props.brain, accountId(), { remove: true });
  };
  return (
    <View testID={prefix()} class="gap-1">
      <View class="flex-row items-center gap-3 py-1.5">
        <Icon name="user-round" />
        <If when={editing()} else={
          <View class="flex-1 min-w-0 gap-0.5">
            <View testID={`${prefix()}-name`}>
              <Text class="text-sm text-foreground">{name()}</Text>
            </View>
            <Text class="text-xs text-muted-foreground">
              {props.account.email === undefined ? line() : `${props.account.email} · ${line()}`}
            </Text>
          </View>
        }>
          <View class="flex-1 min-w-40 flex-row items-center gap-2">
            <View class="flex-1">
              <Input
                testID={`${prefix()}-name-input`}
                size="sm"
                placeholder={t("agents.account.renamePlaceholder")}
                accessibilityLabel={t("agents.account.renamePlaceholder")}
                value={draft()}
                onChange={(e) => draft.set(e.value)}
                onSubmit={() => void saveName()}
              />
            </View>
            <Button testID={`${prefix()}-name-save`} size="sm" onPress={() => void saveName()}>{t("common.save")}</Button>
            <Button variant="ghost" size="sm" onPress={() => editing.set(false)}>{t("common.cancel")}</Button>
          </View>
        </If>
        <If when={props.account.paused && !editing()}>
          <Badge testID={`${prefix()}-paused`} variant="secondary">{t("agents.account.paused")}</Badge>
        </If>
        <If when={!editing()}>
          <DropdownMenu
            testID={`${prefix()}-menu`}
            align="end"
            trigger={<Button variant="ghost" testID={`${prefix()}-more`} size="icon-sm" accessibilityLabel={t("shell.moreActions")}><Icon name="ellipsis" /></Button>}
          >
            <DropdownMenuItem testID={`${prefix()}-sign-in`} icon="refresh-cw" disabled={active() !== null}
              onSelect={() => void signInAgent({ start: props.brain, accountId: accountId() })}>
              {t("agents.account.signInAgain")}
            </DropdownMenuItem>
            <DropdownMenuItem testID={`${prefix()}-rename`} icon="pencil" onSelect={() => { draft.set(props.account.label); editing.set(true); }}>
              {t("agents.account.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem testID={`${prefix()}-pause`} icon={props.account.paused ? "power" : "circle-pause"}
              onSelect={() => void changeAgentAccount(props.brain, accountId(), { paused: !props.account.paused })}>
              {props.account.paused ? t("agents.account.resume") : t("agents.account.pause")}
            </DropdownMenuItem>
            <DropdownMenuItem testID={`${prefix()}-remove`} icon="trash-2" variant="destructive" onSelect={() => void remove()}>
              {t("agents.account.remove")}
            </DropdownMenuItem>
          </DropdownMenu>
        </If>
      </View>
      <If when={active()}>
        {(current) => (
          <View class="-ml-11">
            <SignInPanel signIn={current()} testPrefix={prefix()} />
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * Settings › AI accounts (P-Accounts board; one list, after Zoes' Agents page, 2027-01-01): each AI is one row that says
 * what the person can do now and holds its switch, the Default mark and its ⋯ menu; the AIs this computer lacks fold under
 * their count. The app runs the AI's own sign-in, so nobody types a command (owner 2026-12-07), and there is no field for a
 * program path. Pi has a row once it has a model to use; its API keys have their own page.
 */
export function AgentsPanel(props: AgentsPanelProps) {
  const isDefault = (brain: BrainView) => {
    const view = providersView();
    return view != null && isDefaultAgent(view, brain.id);
  };
  const piHasModels = () => {
    const view = providersView();
    return view != null && modelsOfAgent(view, "pi").some((model) => model.keyProfile || model.admitted);
  };
  const listed = () => (props.brains ?? []).filter((brain) => brain.id !== "pi" || piHasModels());
  // The default AI stays in sight when it is missing.
  const missing = () => listed().filter((brain) => brain.id !== "pi" && brain.outcome === "not-found" && !isDefault(brain));
  const shown = () => listed().filter((brain) => !missing().includes(brain));
  return (
    <View testID="settings-agents" class="gap-6">
      <If when={listed().length > 0} else={
        <If when={props.brains !== undefined}>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t("brain.empty")}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        </If>
      }>
        <View class="gap-2">
          <SettingsGroup testID="settings-agents-list">
            <Each of={shown()} key={(brain) => brain.id}>
              {(brain) => (
                <AgentRow
                  brain={brain()}
                  editor={props.editor}
                  onCheckAgain={props.onCheckAgain}
                  checking={props.checking}
                  checkDisabled={props.checkDisabled}
                />
              )}
            </Each>
            <If when={missing().length > 0}>
              <MissingAgents brains={missing()} onCheckAgain={props.onCheckAgain} checking={props.checking} checkDisabled={props.checkDisabled} />
            </If>
          </SettingsGroup>
          <If when={props.editor.error()}>
            {(message) => <Text role="alert" testID="providers-save-error" class="text-xs text-destructive">{t("providers.saveFailed", { error: message() })}</Text>}
          </If>
        </View>
      </If>
      <SettingsGroup>
        <Row label={t("agents.keysRow")} testID="settings-agents-pi-row">
          <Button testID="settings-agents-pi" variant="outline" size="sm" onPress={() => openSettings("agents/pi")}>
            {t("agents.keysOpen")}
            <Icon name="chevron-right" />
          </Button>
        </Row>
        <ImportProviders />
      </SettingsGroup>
    </View>
  );
}
