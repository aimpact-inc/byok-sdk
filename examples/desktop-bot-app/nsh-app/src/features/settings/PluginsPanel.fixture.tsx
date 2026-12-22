import { mount, Scroll, signal, Text, View } from "nsh";
import type {
  InstalledPluginView, PluginCard, PluginDraftView, PluginsView, PluginWriteView,
} from "../../../../src/bridge/domains/plugins.ts";
import { PluginsPanel, type PluginsPanelProps } from "./PluginsPanel.tsx";
import { Button } from "../../ui/index.ts";

/** Test entry: each `show-<name>` button sets the props of one case, and `calls` lists the callbacks that ran. */
type Case = Partial<Pick<PluginsPanelProps, "view" | "running" | "failure" | "notice" | "review" | "removing" | "deleteData">>;

const RENEWALS: InstalledPluginView = {
  pluginId: "local.creator.renewals", name: "Contract renewals", version: "1.2.0", official: false, status: "on", bots: ["b1", "b2"], keys: [],
};
const CALENDAR: InstalledPluginView = {
  pluginId: "com.aimpact.calendar", name: "Team calendar", version: "2.0.0", official: true, status: "partial",
  attention: "sign_in", bots: [], keys: [],
};
const NOTES: InstalledPluginView = {
  pluginId: "local.creator.notes", name: "Meeting notes", version: "0.3.0", official: false, status: "off", bots: ["b1"], keys: [],
};
const BROKEN: InstalledPluginView = {
  pluginId: "local.creator.broken", name: "Old exporter", version: "0.1.0", official: false, status: "unavailable", bots: [], keys: [],
};

const UNKNOWN: PluginWriteView = {
  id: "0b6e1f3a-1111-4c55-8a51-1f1f1f1f1f1f", plugin: "Contract renewals", title: "Renew Acme contract", at: 1, state: "unknown",
};
const SENDING: PluginWriteView = {
  id: "0b6e1f3a-2222-4c55-8a51-1f1f1f1f1f1f", plugin: "Contract renewals", title: "Renew Globex contract", at: 2, state: "sending",
};
const ANSWERED: PluginWriteView = {
  id: "0b6e1f3a-3333-4c55-8a51-1f1f1f1f1f1f", title: "Send reminder", at: 3, state: "answered",
  answer: "Reminder sent to Dana at 09:14.",
};

/** Drafts conversations asked to install: a new plugin, and a newer version of one installed. */
const FORECAST: PluginDraftView = {
  lineageId: "6a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d", pluginId: "local.creator.forecast", name: "Sales forecast", version: "0.1.0",
  update: false,
};
const RENEWALS_DRAFT: PluginDraftView = {
  lineageId: "7b2e3d4c-5f6a-4b7c-9d8e-0f1a2b3c4d5e", pluginId: RENEWALS.pluginId, name: "Contract renewals", version: "1.3.0",
  update: true,
};

const view = (
  plugins: readonly InstalledPluginView[], writes: readonly PluginWriteView[] = [], drafts: readonly PluginDraftView[] = [],
): PluginsView => ({
  state: "ready", plugins, writes, drafts,
  bundled: [
    { name: "contract-renewals", title: "Contract renewals", installed: plugins.includes(RENEWALS) },
    { name: "team-calendar", title: "Team calendar", installed: plugins.includes(CALENDAR) },
  ],
});
const LIST = view([RENEWALS, CALENDAR, NOTES, BROKEN], [UNKNOWN, SENDING, ANSWERED]);
const WITH_DRAFTS = view([RENEWALS], [], [FORECAST, RENEWALS_DRAFT]);

/** A routine's request, kept exactly as the plugin wrote it: two lines, quotes and an ID-like word. */
const ROUTINE_PROMPT = "List the contracts that end within 30 days.\nFor each, say who signs it and draft a \"renew?\" note.";

const INSTALL_CARD: PluginCard = {
  pluginId: "local.creator.renewals", name: "Contract renewals", version: "1.2.0",
  description: "Keeps track of contracts that are about to end.", official: false,
  consequences: [
    { kind: "reads", source: "contracts.example.com" },
    { kind: "asks", action: "Renew contract" },
    { kind: "signIn", source: "contracts.example.com" },
    { kind: "secret", title: "Contracts API key" },
    {
      kind: "runs", title: "Renewal check", schedule: { minute: 0, hour: 9, daysOfWeek: ["mon"], tz: "UTC" },
      prompt: ROUTINE_PROMPT, on: false,
    },
  ],
  details: { hosts: ["contracts.example.com"], skills: ["Summarize contract"], slots: ["Contract panel"] },
  choosesBots: true, chosenBots: ["b1"], partial: false,
};
const UPDATE_CARD: PluginCard = {
  pluginId: "com.aimpact.calendar", name: "Team calendar", version: "2.1.0", previousVersion: "2.0.0", official: true,
  consequences: [
    { kind: "author" }, { kind: "reads", source: "calendar.example.com" }, { kind: "usesSignIn", source: "calendar.example.com" },
    { kind: "other" },
  ],
  details: { hosts: ["calendar.example.com", "files.example.com"], skills: [], slots: [] },
  choosesBots: false, chosenBots: [], partial: false,
};
const BLOCKED_CARD: PluginCard = { ...INSTALL_CARD, blocked: "conflict" };
const PARTIAL_CARD: PluginCard = {
  pluginId: "local.creator.notes", name: "Meeting notes", version: "0.3.0", official: false, consequences: [],
  details: { hosts: [], skills: ["Write minutes"], slots: [] }, choosesBots: false, chosenBots: [], partial: true,
};

const CASES: Readonly<Record<string, Case>> = {
  loading: {},
  "first read failed": { failure: "The operation failed." },
  empty: { view: view([]) },
  list: { view: LIST },
  damaged: { view: { state: "damaged", plugins: [], writes: [], drafts: [], bundled: view([]).bundled } },
  drafts: { view: WITH_DRAFTS },
  "installing draft": { view: WITH_DRAFTS, running: { action: "install", target: FORECAST.lineageId } },
  "draft taken": { view: WITH_DRAFTS, failure: { action: "install", code: "taken" } },
  updating: { view: LIST, running: { action: "upgrade", target: RENEWALS.pluginId } },
  "up to date": { view: LIST, notice: { outcome: "current", name: "Contract renewals" } },
  "off not saved": { view: LIST, failure: { action: "revoke", code: "not_saved" } },
  "not a plugin": { view: LIST, failure: { action: "install", code: "unreadable" } },
  "install card": { view: LIST, review: { card: INSTALL_CARD, purpose: "install", bots: ["b1"] } },
  "install not saved": {
    view: LIST, review: { card: INSTALL_CARD, purpose: "install", bots: ["b1"] }, failure: { action: "approve", code: "not_saved" },
  },
  "update card": { view: LIST, review: { card: UPDATE_CARD, purpose: "update", bots: [] } },
  "turn on card": { view: LIST, review: { card: PARTIAL_CARD, purpose: "turnOn", bots: [] } },
  "blocked card": { view: LIST, review: { card: BLOCKED_CARD, purpose: "install", bots: ["b1"] } },
  removing: { view: LIST, removing: RENEWALS, deleteData: false },
  "removing with data": { view: LIST, removing: RENEWALS, deleteData: true },
  "keys kept": { view: LIST, removing: RENEWALS, deleteData: true, failure: { action: "uninstall", code: "key_not_removed" } },
  "keys deleted": { view: LIST, removing: RENEWALS, deleteData: true, failure: { action: "uninstall", code: "keys_deleted" } },
  "same-name keys": {
    view: view([{
      ...RENEWALS,
      keys: [
        { entry: "a".repeat(64), title: "Contracts API key", host: "contracts.example.com", stored: true },
        { entry: "b".repeat(64), title: "Contracts API key", host: "archive.example.com", stored: false },
      ],
    }]),
  },
};

const BOTS: PluginsPanelProps["bots"] = [{ id: "b1", name: "Writer" }, { id: "b2", name: "Editor" }];

const shown = signal<Case>({});
const detailsOpen = signal(false);
const calls = signal<readonly string[]>([]);
const record = (call: string) => calls.update((all) => [...all, call]);

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row flex-wrap gap-1">
      <Each of={Object.keys(CASES)}>
        {(name) => (
          <Button testID={`show-${name()}`} size="sm" variant="ghost" onPress={() => shown.set(CASES[name()]!)}>
            {name()}
          </Button>
        )}
      </Each>
    </View>
    <Text>{`calls ${JSON.stringify(calls())}`}</Text>
    <Scroll class="flex-1">
      <PluginsPanel
        view={shown().view}
        running={shown().running ?? null}
        failure={shown().failure ?? null}
        notice={shown().notice ?? null}
        bots={BOTS}
        review={shown().review ?? null}
        removing={shown().removing ?? null}
        deleteData={shown().deleteData ?? false}
        detailsOpen={detailsOpen()}
        onDetailsOpenChange={(open) => detailsOpen.set(open)}
        onInstallFolder={() => record("install folder")}
        onInstallShipped={(name) => record(`install ${name}`)}
        onInstallDraft={(draft) => record(`install draft ${draft.name}`)}
        onUpdateDraft={(draft) => record(`update draft ${draft.name}`)}
        onUpdate={(plugin) => record(`update ${plugin.pluginId}`)}
        onTurnOff={(plugin) => record(`off ${plugin.pluginId}`)}
        onTurnOn={(plugin) => record(`on ${plugin.pluginId}`)}
        onRemove={(plugin) => record(`remove ${plugin.pluginId}`)}
        onEnterKey={(plugin, key) => record(`enter ${key.title} for ${plugin.pluginId}`)}
        onRemoveKey={(plugin, key) => record(`remove ${key.title} from ${plugin.pluginId}`)}
        onBotChange={(botId, on) => record(`bot ${botId} ${on}`)}
        onApprove={() => record("approve")}
        onCancelReview={() => record("cancel card")}
        onDeleteDataChange={(on) => record(`delete data ${on}`)}
        onConfirmRemove={() => record("confirm remove")}
        onCancelRemove={() => record("keep")}
        onCheckWrite={(write) => record(`check ${write.title}`)}
        onDismissWrite={(write) => record(`dismiss ${write.title}`)}
      />
    </Scroll>
  </View>
));
