import { formattingLocale, productToolsetText, t } from "../../i18n.ts";
import { signal, Text, View } from "nsh";
import { bridge, toBridgeCallError } from "../../bridge.ts";
import { permissionsView, reloadPermissionsView } from "../../store.ts";
import type {
  HostToolView, LockedToolsetView, PermissionMutationResult, PermissionRulesView, ToolDecision,
} from "../../../../src/bridge/domains/permissions.ts";
import { Badge, Button, Icon, Select, Tabs, TabsList, TabsTrigger } from "../../ui/index.ts";
import { Row, Section, settingsLook } from "./SettingsLayout.tsx";

/**
 * Settings › What Bots can do, rule parts (ADR-065 D4, #2856, ADR-058 D1 revised): the product's locked tools, and each
 * browser, computer and product tool's allow / ask / deny, shown as one choice per kind of action. The Host stores a
 * decision per tool, so a group's choice writes each of its tools that differs, one after another.
 */

/** One rules change at a time; a refusal shows under the rules, and a stale revision rereads the view. */
const busy = signal(false);
const failure = signal<string | null>(null);

/** Writes `decision` for each of `rows` that differs, each on the revision the previous write returned. */
async function decide(rows: readonly HostToolView[], decision: ToolDecision): Promise<void> {
  if (busy()) return;
  busy.set(true);
  failure.set(null);
  try {
    let revision = permissionsView()?.revision;
    for (const row of rows) {
      if (row.decision === decision || revision === undefined) continue;
      const result: PermissionMutationResult = await bridge.call("permissions.setToolDecision", {
        expectedRevision: revision,
        server: row.server,
        tool: row.tool,
        decision: decision === row.defaultDecision ? null : decision,
      });
      if (!result.ok) {
        failure.set(t(`permissions.refusal.${result.code}`));
        break;
      }
      permissionsView.mutate(result.view);
      revision = result.view.revision;
    }
  } catch (error) {
    failure.set(toBridgeCallError(error).message);
  } finally {
    busy.set(false);
    reloadPermissionsView();
  }
}

const DECISIONS: readonly ToolDecision[] = ["allow", "ask", "deny"];
const ACCESS_ORDER = ["read", "write", "high-risk"] as const;
type Access = (typeof ACCESS_ORDER)[number];

/** A tool's plain name: the app's own words for browser and computer tools, "<toolset> · <tool>" for a product tool. */
function toolName(row: HostToolView, view: PermissionRulesView): string {
  if (row.family === "connected") return row.tool;
  if (row.family !== "product") return t(`permissions.tool.${row.server}/${row.tool}`);
  const toolset = view.productToolsets.find((entry) => entry.id === row.toolsetId);
  return `${productToolsetText(row.toolsetId, "label", toolset?.label ?? row.toolsetId)} · ${row.tool}`;
}

const list = (names: readonly string[]) => new Intl.ListFormat(formattingLocale(), { style: "short", type: "conjunction" }).format(names);

/**
 * One family's tools as one row per kind of action (only looks, changes things, risky), each with Allow / Ask me /
 * Don't allow for the whole group, and Each one to set them one by one. A group whose tools differ selects nothing.
 */
export function ToolGroups(props: { view: PermissionRulesView; testID: string; rows: readonly HostToolView[] }) {
  const groups = () =>
    ACCESS_ORDER.map((access) => ({ access, rows: props.rows.filter((row) => row.access === access) })).filter((group) => group.rows.length > 0);
  return (
    <View testID={props.testID} class={settingsLook.group}>
      <Each of={groups()} key={(group) => group.access}>
        {(group) => <ToolGroup view={props.view} testID={`${props.testID}-${group().access}`} access={group().access} rows={group().rows} />}
      </Each>
    </View>
  );
}

function ToolGroup(props: { view: PermissionRulesView; testID: string; access: Access; rows: readonly HostToolView[] }) {
  const open = signal(false);
  const common = () => {
    const first = props.rows[0]!.decision;
    return props.rows.every((row) => row.decision === first) ? first : null;
  };
  const names = () => list(props.rows.map((row) => toolName(row, props.view)));
  return (
    <View testID={props.testID}>
      <Row start>
        <View class="flex-1 min-w-48 gap-0.5">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm text-foreground">{t(`permissions.tools.access.${props.access}`)}</Text>
            <If when={common() === null}>
              <Text testID={`${props.testID}-mixed`} class="text-xs text-muted-foreground">{t("permissions.tools.mixed")}</Text>
            </If>
          </View>
          <Text class="text-xs text-muted-foreground">{names()}</Text>
          <View class="flex-row">
            <Button testID={`${props.testID}-each`} variant="ghost" size="xs" class="-ml-2 text-muted-foreground" onPress={() => open.update((value) => !value)}>
              {open() ? t("permissions.tools.eachClose") : t("permissions.tools.each")}
            </Button>
          </View>
        </View>
        <Tabs value={common() ?? ""} onValueChange={(value) => void decide(props.rows, value as ToolDecision)}>
          <TabsList testID={`${props.testID}-choice`} accessibilityLabel={t("permissions.tools.choiceLabel", { tool: t(`permissions.tools.access.${props.access}`) })}>
            <TabsTrigger testID={`${props.testID}-allow`} value="allow" disabled={busy()}>{t("permissions.tools.decision.allow")}</TabsTrigger>
            <TabsTrigger testID={`${props.testID}-ask`} value="ask" disabled={busy()}>{t("permissions.tools.decision.ask")}</TabsTrigger>
            <TabsTrigger testID={`${props.testID}-deny`} value="deny" disabled={busy()}>{t("permissions.tools.decision.deny")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </Row>
      <If when={open()}>
        <View class="pl-4">
          <Each of={props.rows} key={(row) => `${row.server}/${row.tool}`}>
            {(row) => (
              <Row
                testID={`permissions-tool-${row().server}-${row().tool}`}
                label={toolName(row(), props.view)}
                status={
                  row().decision === row().defaultDecision
                    ? undefined
                    : t("permissions.tools.changed", { decision: t(`permissions.tools.decision.${row().defaultDecision}`) })
                }
              >
                <DecisionSelect row={row()} name={toolName(row(), props.view)} />
              </Row>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function DecisionSelect(props: { row: HostToolView; name: string }) {
  return (
    <Select
      testID={`permissions-tool-${props.row.server}-${props.row.tool}-decision`}
      items={DECISIONS.map((decision) => ({ value: decision, title: t(`permissions.tools.decision.${decision}`) }))}
      value={props.row.decision}
      disabled={busy()}
      accessibilityLabel={t("permissions.tools.choiceLabel", { tool: props.name })}
      onValueChange={(value) => {
        if (value !== null && value !== props.row.decision) void decide([props.row], value as ToolDecision);
      }}
    />
  );
}

/** The tools a server last listed, and those with a decision, which can be taken back before a task lists them again. */
export function connectedToolNames(server: string, observed: readonly string[] | undefined): readonly string[] {
  const decided = (permissionsView()?.tools ?? []).filter((row) => row.family === "connected" && row.server === server).map((row) => row.tool);
  return [...new Set([...(observed ?? []), ...decided])].sort();
}

/** Allow / Ask me / Don't allow for one tool of a plugin or of a server added by address, beside its name. */
export function ConnectedToolChoice(props: { server: string; tool: string }) {
  const row = () => permissionsView()?.tools.find((entry) =>
    entry.family === "connected" && entry.server === props.server && entry.tool === props.tool);
  return <If when={row()}>{(entry) => <DecisionSelect row={entry()} name={props.tool} />}</If>;
}

/** A refusal or failure of the last rules change. */
export function RulesError() {
  return (
    <If when={failure()}>
      {(message) => <Text role="alert" testID="permissions-error-save" class="text-xs text-destructive">{message()}</Text>}
    </If>
  );
}

/** Each product toolset (locked, read-only) with its own tools' rules under it. */
export function ProductTools(props: { view: PermissionRulesView }) {
  return (
    <Each of={props.view.productToolsets} key={(toolset) => toolset.id}>
      {(toolset) => (
        <Section testID={`permissions-product-${toolset().id}`} title={productToolsetText(toolset().id, "label", toolset().label)} kind="bare">
          <ProductToolsetRow toolset={toolset()} />
          <ToolGroups
            view={props.view}
            testID={`permissions-tools-product-${toolset().id}`}
            rows={(props.view.tools ?? []).filter((row) => row.family === "product" && row.toolsetId === toolset().id)}
          />
        </Section>
      )}
    </Each>
  );
}

function ProductToolsetRow(props: { toolset: LockedToolsetView }) {
  return (
    <View class="gap-1">
      <View class="flex-row flex-wrap items-center gap-2">
        <Badge variant="outline" accessibilityLabel={t("permissions.locked")}>
          <Icon name="lock" />
          {t("permissions.locked")}
        </Badge>
        <Text class="text-xs text-muted-foreground">{t(`permissions.product.attachment.${props.toolset.attachment}`)}</Text>
      </View>
    </View>
  );
}
