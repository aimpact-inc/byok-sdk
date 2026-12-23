import { t } from "../../i18n.ts";
import { effect, signal, Text, View } from "nsh";
import { AGENT_SIGN_IN_ORIGINS, type AgentAccountView, type AgentRuntimeAccounts, type SignInView } from "../../../../src/bridge/domains/agents.ts";
import type { RuntimeView } from "../../../../src/host/settings/types.ts";
import { openAllowedExternalUrl } from "../../links.ts";
import { agentsView, changeAgentAccount, openSettings, refreshUsage, signInAgent } from "../../store.ts";
import { AgentUsage, planOf } from "./UsagePlan.tsx";
import {
  runtimeDisplayName,
  runtimeOutcomeText,
  runtimeStatus,
  runtimeStatusNeedsAttention,
  type RuntimeStatusMeta,
} from "./runtimeStatus.ts";
import { Row, SettingsGroup } from "./SettingsLayout.tsx";
import { ImportProviders } from "./ImportProviders.tsx";
import {
  Avatar, Badge, Button, DropdownMenu, DropdownMenuItem, Empty, EmptyHeader, EmptyTitle, Icon, Input, QrCode, showAlertDialog,
} from "../../ui/index.ts";

export interface AgentsPanelProps {
  /** The last device read's runtimes; undefined before the first read, so only the API keys row shows. */
  runtimes: readonly RuntimeView[] | undefined;
  /** Runs the `checkAuth` read, as the page's own Check again does; also once a sign-in ends. */
  onCheckAgain: () => void;
  checking: boolean;
  checkDisabled: boolean;
}

const ACTIVE: ReadonlySet<SignInView["phase"]> = new Set(["starting", "waiting", "verifying"]);

/** The Host's accounts of `runtime`; undefined without the agents domain. */
function accountsOf(runtime: string): AgentRuntimeAccounts | undefined {
  return agentsView()?.runtimes.find((entry) => entry.runtime === runtime);
}

/** The sign-in the Host runs or last ran for `runtime` (account `null`, the AI's own); null without the agents domain. */
function signInOf(runtime: string): SignInView | null {
  return accountsOf(runtime)?.accounts[0]?.signIn ?? null;
}

const running = (signIn: SignInView | null | undefined): SignInView | null =>
  signIn !== null && signIn !== undefined && ACTIVE.has(signIn.phase) ? signIn : null;

/** Whether the app can sign in to `runtime` by itself: the Host lists it. */
function canSignIn(runtime: string): boolean {
  return agentsView()?.runtimes.some((entry) => entry.runtime === runtime) === true;
}

/** The row's one line: what the person can do with this AI now, in plain words (owner 2026-12-07). */
function statusLine(runtime: RuntimeView, status: RuntimeStatusMeta, signIn: SignInView | null): string {
  const agent = runtimeDisplayName(runtime.id);
  if (signIn !== null && ACTIVE.has(signIn.phase)) {
    return signIn.phase === "verifying" ? t("agents.row.verifying") : t("agents.row.signingIn");
  }
  if (signIn?.phase === "failed") return t(`agents.row.failed.${signIn.error ?? "exited"}`);
  if (runtime.outcome === "not-found") return t("agents.row.notInstalled");
  if (runtime.outcome === "timeout") return t("agents.signIn.timedOut");
  if (runtimeStatusNeedsAttention(status)) {
    switch (status.key) {
      case "signed-out":
        return t("agents.row.signedOut");
      case "needs-update":
        return t("agents.row.needsUpdate");
      case "version-blocked":
        return t("agents.notice.blockedDetail", { agent });
      default:
        return runtimeOutcomeText(runtime);
    }
  }
  if (runtime.authPresent === true) return t("agents.row.ready");
  return t("agents.signIn.notChecked", { agent });
}

/**
 * A sign-in in progress (P-Accounts board): the AI's own login program opened the browser; for when it did not, the
 * link as a QR code for a phone, the one-time code, the link itself, and where the program asks for it, a field for the
 * code the browser shows.
 */
function SignInPanel(props: { signIn: SignInView; testPrefix: string }) {
  const id = () => props.signIn.runtime;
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

function AgentRow(props: { runtime: RuntimeView } & Pick<AgentsPanelProps, "onCheckAgain" | "checking" | "checkDisabled">) {
  const id = () => props.runtime.id;
  const agent = () => runtimeDisplayName(id());
  const status = () => runtimeStatus(props.runtime);
  const signIn = () => signInOf(id());
  const active = () => {
    const current = signIn();
    return current !== null && ACTIVE.has(current.phase) ? current : null;
  };
  const starting = signal(false);
  const start = async () => {
    starting.set(true);
    try {
      await signInAgent({ start: id() });
    } finally {
      starting.set(false);
    }
  };
  // A sign-in that ends signed in reads the runtimes again, so the row turns ready by itself.
  let lastPhase: SignInView["phase"] | null = null;
  effect(() => {
    const phase = signIn()?.phase ?? null;
    if (phase === "signedIn" && lastPhase !== null && lastPhase !== "signedIn") props.onCheckAgain();
    lastPhase = phase;
  });
  // The one button the row shows: sign in where the app can, else check again; a signed-in AI shows none, and its
  // switch account and check again sit in its ⋯ menu.
  const action = () => {
    if (active() !== null) return null;
    if (props.runtime.outcome === "available" && canSignIn(id())) {
      return props.runtime.authPresent === true ? null : "signIn";
    }
    return "check";
  };
  const canSwitch = () => active() === null && props.runtime.outcome === "available" && canSignIn(id()) && props.runtime.authPresent === true;
  const checkAgain = () => {
    props.onCheckAgain();
    void refreshUsage(id()).catch(() => undefined);
  };
  return (
    <View testID={`settings-agent-${id()}`} class="border-t border-border first:border-t-0">
      <Row>
        <View class="flex-1 min-w-48 flex-row items-center gap-3">
          <Avatar name={agent()} />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-foreground">{agent()}</Text>
              <If when={planOf(id())}>
                {(plan) => <Badge testID={`settings-agent-${id()}-plan`} variant="secondary" accessibilityLabel={plan()}>{plan()}</Badge>}
              </If>
            </View>
            <View testID={`settings-agent-${id()}-line`}>
              <Text class="text-xs text-muted-foreground">{statusLine(props.runtime, status(), signIn())}</Text>
            </View>
          </View>
        </View>
        <AgentUsage runtimeId={id()} />
        <View class="flex-row items-center gap-2">
          <If when={status().key !== "signed-in"}>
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
          <If when={action() !== "check"}>
            <DropdownMenu
              testID={`settings-agent-${id()}-menu`}
              align="end"
              trigger={
                <Button variant="ghost" testID={`settings-agent-${id()}-more`} size="icon-sm" accessibilityLabel={t("agents.moreFor", { agent: agent() })}>
                  <Icon name="ellipsis" />
                </Button>
              }
            >
              <If when={canSwitch()}>
                <DropdownMenuItem testID={`settings-agent-${id()}-sign-in`} icon="user-round" onSelect={() => void start()}>
                  {t("agents.switchAccount")}
                </DropdownMenuItem>
              </If>
              <DropdownMenuItem testID={`settings-agent-${id()}-check-again`} icon="refresh-cw" disabled={props.checkDisabled} onSelect={checkAgain}>
                {t("common.checkAgain")}
              </DropdownMenuItem>
            </DropdownMenu>
          </If>
        </View>
      </Row>
      <If when={active()}>{(current) => <SignInPanel signIn={current()} testPrefix={`settings-agent-${id()}`} />}</If>
      <If when={accountsOf(id())?.multiple === true && props.runtime.outcome === "available" ? accountsOf(id()) : undefined}>
        {(entry) => <OtherAccounts entry={entry()} />}
      </If>
    </View>
  );
}

/** An AI's other accounts (#2885): one row each, then "add another account" with its sign-in. */
function OtherAccounts(props: { entry: AgentRuntimeAccounts }) {
  const id = () => props.entry.runtime;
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
        {(account) => <AccountRow runtime={id()} account={account()} number={others().indexOf(account()) + 2} />}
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
function AccountRow(props: { runtime: string; account: AgentAccountView; number: number }) {
  const accountId = () => props.account.accountId!;
  const prefix = () => `settings-agent-${props.runtime}-account-${props.number}`;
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
    await changeAgentAccount(props.runtime, accountId(), { label: draft() });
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
    if (answer.action === "remove") await changeAgentAccount(props.runtime, accountId(), { remove: true });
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
              onSelect={() => void signInAgent({ start: props.runtime, accountId: accountId() })}>
              {t("agents.account.signInAgain")}
            </DropdownMenuItem>
            <DropdownMenuItem testID={`${prefix()}-rename`} icon="pencil" onSelect={() => { draft.set(props.account.label); editing.set(true); }}>
              {t("agents.account.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem testID={`${prefix()}-pause`} icon={props.account.paused ? "power" : "circle-pause"}
              onSelect={() => void changeAgentAccount(props.runtime, accountId(), { paused: !props.account.paused })}>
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
 * Settings › AI accounts (P-Accounts board): one row per AI with what the person can do now and one button; the app
 * runs the AI's own sign-in, so nobody types a command (owner 2026-12-07). API keys (Pi) sit on their own row. Version,
 * program path and checks stay in Technical details.
 */
export function AgentsPanel(props: AgentsPanelProps) {
  const clis = () => (props.runtimes ?? []).filter((runtime) => runtime.id !== "pi");
  return (
    <View testID="settings-agents" class="gap-6">
      <If when={clis().length > 0} else={
        <If when={props.runtimes !== undefined}>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t("runtime.empty")}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        </If>
      }>
        <SettingsGroup testID="settings-agents-list">
          <Each of={clis()} key={(runtime) => runtime.id}>
            {(runtime) => (
              <AgentRow
                runtime={runtime()}
                onCheckAgain={props.onCheckAgain}
                checking={props.checking}
                checkDisabled={props.checkDisabled}
              />
            )}
          </Each>
        </SettingsGroup>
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
