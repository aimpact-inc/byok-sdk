import { formatListTime, formatNumber, t } from "../../i18n.ts";
import { resource, signal, Text, View } from "nsh";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import { connectView, hostReady, reloadConnectView, stateHintCount } from "../../store.ts";
import type {
  InboundMcpCallLogEntry,
  InboundMcpKeyView,
  InboundMcpView,
  McpTestResult,
} from "../../../../src/bridge/domains/connect.ts";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Icon,
  Input,
  Spinner,
  Switch,
  showAlertDialog,
} from "../../ui/index.ts";
import { CopyButton } from "../../components/index.ts";
import { AccountSection, createConnectCommand } from "./AccountSection.tsx";
import { ErrorText, Row, Section } from "./SettingsLayout.tsx";

/**
 * Settings › Connect apps (ADR-065 D2): the product account this build signs in to (device approval in the browser, so
 * no password or token enters the app) and the MCP server other apps on this computer use, with keys shown once and a
 * log of their calls. Each part shows only when the build has it; a build with neither has no such page.
 */
export function ConnectAppsPage(props: { part: "account" | "apps" }) {
  const failure = () => {
    const error = connectView.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  return (
    <View testID="connect-page" class="gap-6">
      <If when={failure()}>
        {(message) => (
          <View role="alert" testID="connect-error" class="flex-row items-center gap-3">
            <Text class="flex-1 text-xs text-destructive">{t("connect.unavailable", { error: message() })}</Text>
            <Button testID="connect-retry" variant="outline" size="sm" loading={connectView.loading()} onPress={reloadConnectView}>
              {t("common.retry")}
            </Button>
          </View>
        )}
      </If>
      <If when={hostReady() && failure() === null && connectView() === undefined}>
        <Spinner label={t("connect.loading")} />
      </If>
      <If when={props.part === "account" ? connectView()?.account : undefined}>
        {(account) => <AccountSection account={account()} />}
      </If>
      <If when={props.part === "apps" ? connectView()?.inboundMcp : undefined}>
        {(mcp) => <InboundMcpSection mcp={mcp()} />}
      </If>
    </View>
  );
}

const mcpCommand = createConnectCommand();

function InboundMcpSection(props: { mcp: InboundMcpView }) {
  const creating = signal(false);
  const activeKeys = () => props.mcp.keys.filter((key) => key.revokedAt === null);
  const revokedKeys = () => props.mcp.keys.filter((key) => key.revokedAt !== null);
  return (
    <>
      <Section
        testID="connect-mcp"
        title={t("connect.mcp.title")}
      >
        <Row label={t("connect.mcp.enable")}>
          <Switch
            testID="connect-mcp-enabled"
            checked={props.mcp.enabled}
            disabled={mcpCommand.busy()}
            accessibilityLabel={t("connect.mcp.enable")}
            onChange={(enabled) => void mcpCommand.run(() => bridge.call("connect.mcpSetEnabled", { enabled }))}
          />
        </Row>
        <If when={props.mcp.enabled}>
          <If when={props.mcp.endpointUrl}>
            {(url) => (
              <Row label={t("connect.mcp.http")} start>
                <View class="flex-row items-center gap-2 min-w-0">
                  <View selectable>
                    <Text testID="connect-mcp-endpoint" class="text-xs font-mono text-foreground">{url()}</Text>
                  </View>
                  <CopyButton text={url()} accessibilityLabel={t("connect.mcp.copyEndpoint")} />
                </View>
              </Row>
            )}
          </If>
          <Row
            label={t("connect.mcp.stdio")}
            start
          >
            <View class="flex-row items-center gap-2 min-w-0">
              <View selectable class="min-w-0 flex-1">
                <Text testID="connect-mcp-stdio" class="text-xs font-mono text-foreground">{stdioLine(props.mcp)}</Text>
              </View>
              <CopyButton text={stdioLine(props.mcp)} accessibilityLabel={t("connect.mcp.copyCommand")} />
            </View>
          </Row>
          <McpTestRow />
        </If>
        <If when={mcpCommand.error()}>
          {(message) => (
            <Row>
              <ErrorText testID="connect-mcp-error" class="flex-1" message={message()} />
            </Row>
          )}
        </If>
      </Section>

      <Section
        testID="connect-mcp-keys"
        title={t("connect.keys.title")}
        trailing={
          <Button testID="connect-key-new" variant="outline" size="sm" disabled={mcpCommand.busy()} onPress={() => creating.set(true)}>
            <Icon name="plus" />
            {t("connect.keys.new")}
          </Button>
        }
      >
        <If when={props.mcp.keys.length === 0}>
          <Row>
            <Text testID="connect-keys-none" class="flex-1 text-xs text-muted-foreground">{t("connect.keys.none")}</Text>
          </Row>
        </If>
        <Each of={activeKeys()} key={(key) => key.keyId}>
          {(key) => <KeyRow mcp={props.mcp} keyView={key()} />}
        </Each>
        <Each of={revokedKeys()} key={(key) => key.keyId}>
          {(key) => <KeyRow mcp={props.mcp} keyView={key()} />}
        </Each>
      </Section>

      <CallLog mcp={props.mcp} />

      <NewKeyDialog mcp={props.mcp} open={creating()} onClose={() => creating.set(false)} />
    </>
  );
}

const quote = (part: string) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`);
const stdioLine = (mcp: InboundMcpView) => [mcp.stdio.command, ...mcp.stdio.args].map(quote).join(" ");

function scopeLabel(mcp: InboundMcpView, scope: string): string {
  return mcp.scopes.find((spec) => spec.id === scope)?.label ?? scope;
}

function McpTestRow() {
  const result = signal<McpTestResult | null>(null);
  const testing = signal(false);
  const test = async () => {
    testing.set(true);
    try {
      result.set(await bridge.call("connect.mcpTest", undefined));
    } catch (error) {
      result.set({ ok: false, code: "mcp_unavailable", message: toBridgeCallError(error).message, latencyMs: 0 });
    } finally {
      testing.set(false);
    }
  };
  return (
    <Row label={t("connect.mcp.test")}>
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={result()}>
          {(shown) => (
            <Badge
              testID="connect-mcp-test-result"
              variant={shown().ok ? "success" : "destructive"}
              accessibilityLabel={testText(shown())}
            >
              {testText(shown())}
            </Badge>
          )}
        </If>
        <Button testID="connect-mcp-test" variant="outline" size="sm" loading={testing()} onPress={() => void test()}>
          {t("connect.mcp.testRun")}
        </Button>
      </View>
    </Row>
  );
}

function testText(result: McpTestResult): string {
  return result.ok
    ? t("connect.mcp.testOk", { tools: formatNumber(result.toolCount), ms: formatNumber(result.latencyMs) })
    : t("connect.mcp.testFailed", { error: result.message });
}

function KeyRow(props: { mcp: InboundMcpView; keyView: InboundMcpKeyView }) {
  const key = () => props.keyView;
  const revoked = () => key().revokedAt !== null;
  const revoke = async () => {
    const answer = await showAlertDialog({
      title: t("connect.keys.revokeTitle", { name: key().name }),
      actions: [
        { label: t("common.cancel"), role: "cancel", id: "cancel" },
        { label: t("connect.keys.revoke"), role: "destructive", id: "revoke" },
      ],
      closeOnEscape: true,
    });
    if (answer.action === "revoke") await mcpCommand.run(() => bridge.call("connect.mcpRevokeKey", { keyId: key().keyId }));
  };
  const used = () => {
    const at = key().lastUsedAt;
    return at === null ? t("connect.keys.neverUsed") : t("connect.keys.lastUsed", { time: formatListTime(at) });
  };
  return (
    <Row testID={`connect-key-${key().keyId}`}>
      <View class="flex-1 min-w-40 gap-1">
        <View class="flex-row flex-wrap items-center gap-2">
          <Icon name="key-round" class={revoked() ? "text-muted-foreground" : "text-foreground"} />
          <Text class={revoked() ? "text-sm text-muted-foreground" : "text-sm text-foreground"}>{key().name}</Text>
          <If when={revoked()}>
            <Badge variant="outline" accessibilityLabel={t("connect.keys.revoked")}>{t("connect.keys.revoked")}</Badge>
          </If>
        </View>
        <Text class="text-xs text-muted-foreground">
          {key().scopes.map((scope) => scopeLabel(props.mcp, scope)).join(" · ")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {revoked()
            ? t("connect.keys.revokedAt", { time: formatListTime(key().revokedAt ?? 0) })
            : t("connect.keys.created", { time: formatListTime(key().createdAt), used: used() })}
        </Text>
      </View>
      <If when={!revoked()}>
        <Button testID={`connect-key-revoke-${key().keyId}`} variant="ghost" size="sm" disabled={mcpCommand.busy()} onPress={() => void revoke()}>
          {t("connect.keys.revoke")}
        </Button>
      </If>
    </Row>
  );
}

/**
 * New key (ADR-065 D2b): a name and its scopes; the Host answers with the key once. It shows here, selectable with a
 * Copy button, until Done: the Host keeps only its hash, so it cannot be shown again.
 */
function NewKeyDialog(props: { mcp: InboundMcpView; open: boolean; onClose: () => void }) {
  const name = signal("");
  const scopes = signal<ReadonlySet<string>>(new Set());
  const secret = signal<string | null>(null);
  const error = signal<string | null>(null);
  const busy = signal(false);
  const reset = () => {
    name.set("");
    scopes.set(new Set(props.mcp.scopes.filter((scope) => scope.defaultSelected === true).map((scope) => scope.id)));
    secret.set(null);
    error.set(null);
  };
  reset();
  const close = () => {
    if (busy()) return;
    reset();
    props.onClose();
  };
  const toggle = (scope: string, on: boolean) => {
    const next = new Set(scopes());
    if (on) next.add(scope);
    else next.delete(scope);
    scopes.set(next);
  };
  const ready = () => name().trim() !== "" && scopes().size > 0 && !busy();
  const create = async () => {
    if (!ready()) return;
    busy.set(true);
    error.set(null);
    try {
      const created = await bridge.call("connect.mcpCreateKey", { name: name().trim(), scopes: [...scopes()] });
      secret.set(created.secretOnce);
    } catch (failure) {
      error.set(toBridgeCallError(failure).message);
    } finally {
      busy.set(false);
      reloadConnectView();
    }
  };
  return (
    <Dialog testID="connect-key-dialog" open={props.open} onOpenChange={(open) => !open && close()} closeOnBackdropPress={false}>
      <DialogHeader>
        <DialogTitle>{secret() === null ? t("connect.keys.newTitle") : t("connect.keys.createdTitle")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="gap-4">
        <If
          when={secret()}
          else={
            <>
              <Field>
                <FieldLabel>{t("connect.keys.name")}</FieldLabel>
                <Input
                  testID="connect-key-name"
                  value={name()}
                  maxLength={64}
                  placeholder={t("connect.keys.namePlaceholder")}
                  accessibilityLabel={t("connect.keys.name")}
                  onChange={(event) => name.set(event.value)}
                />
              </Field>
              <View class="gap-2" role="group" accessibilityLabel={t("connect.keys.scopes")}>
                <Text class="text-sm font-medium text-foreground">{t("connect.keys.scopes")}</Text>
                <Each of={props.mcp.scopes} key={(scope) => scope.id}>
                  {(scope) => (
                    <View class="flex-row items-start gap-3">
                      <Checkbox
                        testID={`connect-key-scope-${scope().id}`}
                        checked={scopes().has(scope().id)}
                        accessibilityLabel={scope().label}
                        onChange={(on) => toggle(scope().id, on)}
                      />
                      <Text class="flex-1 text-sm text-foreground">{scope().label}</Text>
                    </View>
                  )}
                </Each>
              </View>
              <If when={error()}>
                {(message) => <Text role="alert" testID="connect-key-error" class="text-xs text-destructive">{message()}</Text>}
              </If>
            </>
          }
        >
          {(shown) => (
            <Card size="xs" variant="warning" class="gap-2">
              <View class="flex-row items-center gap-2">
                <View selectable class="flex-1 min-w-0">
                  <Text testID="connect-key-secret" class="text-xs font-mono text-foreground">{shown()}</Text>
                </View>
                <CopyButton text={shown()} accessibilityLabel={t("connect.keys.copy")} />
              </View>
              <Text class="text-xs text-muted-foreground">{t("connect.keys.once")}</Text>
            </Card>
          )}
        </If>
      </DialogBody>
      <DialogFooter>
        <View class="flex-row flex-wrap items-center gap-2">
          <If
            when={secret() === null}
            else={
              <Button testID="connect-key-done" onPress={close}>
                {t("common.done")}
              </Button>
            }
          >
            <Button testID="connect-key-cancel" variant="outline" disabled={busy()} onPress={close}>
              {t("common.cancel")}
            </Button>
            <Button testID="connect-key-create" loading={busy()} disabled={!ready()} onPress={() => void create()}>
              {t("connect.keys.create")}
            </Button>
          </If>
        </View>
      </DialogFooter>
    </Dialog>
  );
}

const OUTCOME_BADGE: Readonly<Record<InboundMcpCallLogEntry["outcome"], "success" | "warning" | "destructive" | "outline">> = {
  ok: "success",
  unauthorized: "destructive",
  forbidden: "destructive",
  invalid_params: "warning",
  tool_error: "warning",
  rate_limited: "warning",
  cancelled: "outline",
  unavailable: "destructive",
};

const LOG_PAGE = 20;

/**
 * The call log (ADR-065 D2b): metadata only, newest first, read again when the Host says something changed (a new
 * call bumps `recentCallsCount`). More loads the next page before the oldest row shown.
 */
function CallLog(props: { mcp: InboundMcpView }) {
  // Every row loaded so far, newest first. A refresh puts the newest page on top and keeps the older pages when the two
  // meet (ids are sequential); after a gap it starts again from the newest page.
  const loaded = signal<readonly InboundMcpCallLogEntry[]>([]);
  const exhausted = signal(false);
  const loadingMore = signal(false);
  const latest = resource(
    () => (hostReady() ? { tick: stateHintCount(), count: props.mcp.recentCallsCount } : false),
    async () => {
      const page = await bridge.call("connect.mcpCallLog", { limit: LOG_PAGE });
      const previous = loaded();
      const oldestNew = page.at(-1);
      const meets = previous.length > 0 && (oldestNew === undefined || oldestNew.id <= previous[0]!.id + 1);
      if (meets) {
        const newestOld = previous[0]!.id;
        loaded.set([...page.filter((row) => row.id > newestOld), ...previous]);
      } else {
        loaded.set(page);
        exhausted.set(page.length < LOG_PAGE);
      }
      return page;
    },
  );
  const rows = () => loaded();
  const more = async () => {
    const last = rows().at(-1);
    if (last === undefined || loadingMore()) return;
    loadingMore.set(true);
    try {
      const page = await bridge.call("connect.mcpCallLog", { limit: LOG_PAGE, beforeId: last.id });
      // A refresh that restarted the list meanwhile makes this page stale.
      if (loaded().at(-1)?.id !== last.id) return;
      loaded.set([...loaded(), ...page]);
      exhausted.set(page.length < LOG_PAGE);
    } finally {
      loadingMore.set(false);
    }
  };
  const failure = () => {
    const error = latest.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  return (
    <Section testID="connect-mcp-log" title={t("connect.log.title")}>
      <If when={failure()}>
        {(message) => (
          <Row>
            <Text role="alert" class="flex-1 text-xs text-destructive">{t("connect.log.error", { error: message() })}</Text>
          </Row>
        )}
      </If>
      <If when={latest() !== undefined && rows().length === 0}>
        <Row>
          <Text testID="connect-log-none" class="flex-1 text-xs text-muted-foreground">{t("connect.log.none")}</Text>
        </Row>
      </If>
      <Each of={rows()} key={(row) => row.id}>
        {(row) => <CallRow row={row()} />}
      </Each>
      <If when={rows().length > 0 && !exhausted()}>
        <Row>
          <Button testID="connect-log-more" variant="ghost" size="sm" loading={loadingMore()} onPress={() => void more()}>
            {t("connect.log.more")}
          </Button>
        </Row>
      </If>
    </Section>
  );
}

function CallRow(props: { row: InboundMcpCallLogEntry }) {
  const what = () => (props.row.method === "tools/call" && props.row.toolName !== null ? props.row.toolName : props.row.method);
  const who = () => props.row.keyName ?? t("connect.log.noKey");
  return (
    <Row testID={`connect-log-${props.row.id}`}>
      <View class="flex-1 min-w-40 gap-0.5">
        <Text class="text-sm font-mono text-foreground">{what()}</Text>
        <Text class="text-xs text-muted-foreground">
          {t("connect.log.meta", {
            key: who(),
            transport: t(`connect.log.transport.${props.row.transport}`),
            time: formatListTime(props.row.at),
            ms: formatNumber(props.row.durationMs),
          })}
        </Text>
      </View>
      <Badge variant={OUTCOME_BADGE[props.row.outcome]} accessibilityLabel={t(`connect.log.outcome.${props.row.outcome}`)}>
        {t(`connect.log.outcome.${props.row.outcome}`)}
      </Badge>
    </Row>
  );
}
