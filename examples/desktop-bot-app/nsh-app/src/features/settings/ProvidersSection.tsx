import { signal, Text, untracked, View } from "nsh";
import { toBridgeCallError } from "../../bridge.ts";
import { formatDate, t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import { clearProviderExhaustion, providersView, reloadProvidersView, saveProviders } from "../../store.ts";
import type {
  ModelProfileOverlay,
  ProviderConfiguration,
  ProviderModelView,
  ProvidersView,
} from "../../../../src/bridge/domains/settings.ts";
import {
  Badge, Button, DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuItem, Icon, Input, Switch, Tabs, TabsList, TabsTrigger,
} from "../../ui/index.ts";
import { modelName } from "./modelGroups.ts";
import { Row, SettingsGroup } from "./SettingsLayout.tsx";

type Tier = "fast" | "deep";

/** No default: each Bot then talks on its own AI. */
const EACH_BOT = "";

/** The configuration with `coordinator` set to `id`, or without one for `EACH_BOT`. */
export function withCoordinator(configuration: ProviderConfiguration, id: string): ProviderConfiguration {
  const { coordinator: _previous, ...rest } = configuration;
  return id === EACH_BOT ? rest : { ...rest, coordinator: id };
}

/** The order the Bot tries the AIs that are on in: the owner's rank first (lower first), then the name. */
export function orderedWorkers(view: ProvidersView): ProviderModelView[] {
  const rank = (model: ProviderModelView) => model.effective.priority ?? Number.MAX_SAFE_INTEGER;
  return view.models
    .filter((model) => model.executor && model.effective.enabled)
    .slice()
    .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}

/** The configuration with `id` moved `by` places in the work order; every listed AI gets its rank 1..n. */
export function moveWorker(view: ProvidersView, id: string, by: -1 | 1): ProviderConfiguration {
  const order = orderedWorkers(view).map((model) => model.id);
  const from = order.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= order.length) return view.configuration;
  [order[from], order[to]] = [order[to]!, order[from]!];
  const overlays = { ...view.configuration.overlays };
  order.forEach((key, index) => {
    overlays[key] = { ...overlays[key], priority: index + 1 };
  });
  return { ...view.configuration, overlays };
}

/** Whether the owner set the work order: an AI that does work carries a rank of theirs ("I'll order them"). */
export function ownerOrdered(view: ProvidersView): boolean {
  return view.models.some((model) => model.executor && view.configuration.overlays?.[model.id]?.priority !== undefined);
}

/**
 * "Automatic" or "I'll order them" (settings review 2026-12-10). Automatic drops every rank, so the Host lists the AIs in
 * their own order and the Bot picks by task and quota left (ADR-064 D4); ordering ranks them 1..n as they show now.
 */
export function withOrdering(view: ProvidersView, ordered: boolean): ProviderConfiguration {
  const overlays: Record<string, ModelProfileOverlay> = {};
  for (const [id, overlay] of Object.entries(view.configuration.overlays ?? {})) {
    const { priority: _rank, ...rest } = overlay;
    if (Object.keys(rest).length > 0) overlays[id] = rest;
  }
  if (ordered) {
    orderedWorkers(view).forEach((model, index) => {
      overlays[model.id] = { ...overlays[model.id], priority: index + 1 };
    });
  }
  return { ...view.configuration, overlays };
}

/** The configuration with `patch` laid over `id`'s own preferences (an emptied note is dropped). */
export function withOverlay(view: ProvidersView, id: string, patch: ModelProfileOverlay): ProviderConfiguration {
  const next: Record<string, unknown> = { ...view.configuration.overlays?.[id], ...patch };
  if (typeof next.note === "string" && next.note.trim() === "") delete next.note;
  return { ...view.configuration, overlays: { ...view.configuration.overlays, [id]: next as ModelProfileOverlay } };
}

/** The models of one AI (`brain`) that can take work or talk, in the Host's order. */
export function modelsOfAgent(view: ProvidersView, brain: string): ProviderModelView[] {
  return view.models.filter((model) => model.brain === brain && (model.executor || model.coordinator !== undefined));
}

/** Whether `brain` has the default: the model that every Bot talks with. */
export function isDefaultAgent(view: ProvidersView, brain: string): boolean {
  const id = view.configuration.coordinator;
  return id !== undefined && view.models.some((model) => model.id === id && model.brain === brain);
}

/** The model that Set as default picks for an AI: its own usual one, else its first that can talk; none for an AI that cannot. */
export function defaultModelOf(view: ProvidersView, brain: string): ProviderModelView | undefined {
  const talking = modelsOfAgent(view, brain).filter((model) => model.coordinator !== undefined);
  return talking.find((model) => !model.keyProfile && model.logicalModelId === undefined) ?? talking[0];
}

/** The configuration with `id` as the default, turned on when it was off. */
export function withDefault(view: ProvidersView, id: string): ProviderConfiguration {
  const on = view.models.find((model) => model.id === id)?.effective.enabled !== false;
  return withCoordinator(on ? view.configuration : withOverlay(view, id, { enabled: true }), id);
}

/** The configuration with these models on or off. A default that goes off is the default no longer. */
export function withEnabled(view: ProvidersView, ids: readonly string[], on: boolean): ProviderConfiguration {
  const overlays = { ...view.configuration.overlays };
  for (const id of ids) overlays[id] = { ...overlays[id], enabled: on };
  const next = { ...view.configuration, overlays };
  return !on && next.coordinator !== undefined && ids.includes(next.coordinator) ? withCoordinator(next, EACH_BOT) : next;
}

function tierOf(model: ProviderModelView): Tier | undefined {
  return model.effective.status === "classified" ? model.effective.tier.value : undefined;
}

/** What the owner should know of a model in a few words: out of allowance or not usable now, what it is for, their note. */
export function modelFacts(model: ProviderModelView): string[] {
  const facts: string[] = [];
  if (model.exhausted) facts.push(t("providers.outUntil", { at: formatDate(model.exhausted.until) }));
  else if (model.effective.unavailable) facts.push(t("providers.unavailable"));
  else if (model.quota?.kind === "reauth_required") facts.push(t("providers.signInAgain"));
  const tier = tierOf(model);
  if (tier !== undefined) facts.push(t(`providers.tier.${tier}`));
  if (model.effective.note) facts.push(model.effective.note.value);
  return facts;
}

/** Saves of `settings.setProviders` from AI accounts: one at a time, and the last one's failure. */
export interface ProvidersEditor {
  readonly saving: () => boolean;
  readonly error: () => string | null;
  /** Saves what `next` makes of the configuration that shows now; resolves to whether it was saved. */
  readonly save: (next: (view: ProvidersView) => ProviderConfiguration) => Promise<boolean>;
  /** Lets a model that ran out of allowance take work again now. */
  readonly resume: (id: string) => void;
}

export function createProvidersEditor(): ProvidersEditor {
  const saving = signal(false);
  const error = signal<string | null>(null);
  const run = async (work: () => Promise<void>): Promise<boolean> => {
    if (saving()) return false;
    saving.set(true);
    error.set(null);
    try {
      await work();
      return true;
    } catch (failure) {
      error.set(toBridgeCallError(failure).message);
      return false;
    } finally {
      saving.set(false);
    }
  };
  return {
    saving,
    error,
    save: async (next) => {
      const view = providersView();
      return view != null && (await run(() => saveProviders(next(view))));
    },
    resume: (id) => {
      const view = providersView();
      if (view) void run(() => clearProviderExhaustion(view.deviceId, id));
    },
  };
}

/** The `Default` badge beside the AI, or the model, that every Bot talks with. */
export function DefaultBadge(props: { testID: string }) {
  return <Badge testID={props.testID} variant="secondary">{t("onboarding.default")}</Badge>;
}

/** The ⋯ menu's Default entry: ticked on the default one; a press there gives each Bot its own AI back. */
export function DefaultMenuItem(props: { testID: string; model: ProviderModelView; checked: boolean; editor: ProvidersEditor }) {
  return (
    <DropdownMenuCheckboxItem
      testID={props.testID}
      checked={props.checked}
      disabled={props.editor.saving()}
      onSelect={() =>
        props.editor.save((view) => (props.checked ? withCoordinator(view.configuration, EACH_BOT) : withDefault(view, props.model.id)))
      }
    >
      {t("onboarding.makeDefault")}
    </DropdownMenuCheckboxItem>
  );
}

/** What a model is best for and the owner's note about it, as entries of a ⋯ menu. */
export function ModelMenuItems(props: { model: ProviderModelView; editor: ProvidersEditor; onNote: () => void }) {
  return (
    <>
      <Each of={["deep", "fast"] as const} key={(tier) => tier}>
        {(tier) => (
          <DropdownMenuCheckboxItem
            testID={`provider-${props.model.id}-tier-${tier()}`}
            checked={tierOf(props.model) === tier()}
            disabled={props.editor.saving()}
            onSelect={() =>
              props.editor.save((view) =>
                withOverlay(
                  view,
                  props.model.id,
                  props.model.effective.status === "classified"
                    ? { tier: tier() }
                    : { classification: { tier: tier(), capabilities: [] } },
                ),
              )
            }
          >
            {t(`providers.tierFor.${tier()}`)}
          </DropdownMenuCheckboxItem>
        )}
      </Each>
      <DropdownMenuItem testID={`provider-${props.model.id}-note`} icon="pencil" onSelect={props.onNote}>
        {t("providers.noteEdit")}
      </DropdownMenuItem>
    </>
  );
}

/** The field for the owner's note about a model, which the Bot reads when it hands out work. */
export function NoteEditor(props: { model: ProviderModelView; editor: ProvidersEditor; onClose: () => void }) {
  const draft = signal(untracked(() => props.model.effective.note?.value ?? ""));
  const save = () => {
    const note = draft();
    props.onClose();
    props.editor.save((view) => withOverlay(view, props.model.id, { note }));
  };
  return (
    <View class="w-full flex-row items-center gap-2 pb-3">
      <Input
        testID={`provider-${props.model.id}-note-input`}
        class="flex-1"
        size="sm"
        value={draft()}
        maxLength={200}
        placeholder={t("providers.notePlaceholder")}
        accessibilityLabel={t("providers.noteLabel", { name: props.model.label })}
        onChange={(e) => draft.set(e.value)}
        onSubmit={save}
      />
      <Button testID={`provider-${props.model.id}-note-save`} size="sm" disabled={props.editor.saving()} onPress={save}>
        {t("common.save")}
      </Button>
      <Button testID={`provider-${props.model.id}-note-cancel`} variant="ghost" size="sm" onPress={props.onClose}>
        {t("common.cancel")}
      </Button>
    </View>
  );
}

/** Use it again now, while the model is marked as out of allowance. */
export function ResumeButton(props: { model: ProviderModelView; editor: ProvidersEditor }) {
  return (
    <If when={props.model.exhausted}>
      <Button
        testID={`provider-${props.model.id}-resume`}
        variant="outline"
        size="sm"
        disabled={props.editor.saving()}
        onPress={() => props.editor.resume(props.model.id)}
      >
        {t("providers.resumeNow")}
      </Button>
    </If>
  );
}

/** One model in an AI's open row: its name, what it is for, its ⋯ menu and its switch. */
export function ModelRow(props: { model: ProviderModelView; isDefault: boolean; editor: ProvidersEditor }) {
  const id = () => props.model.id;
  const noting = signal(false);
  return (
    <View testID={`provider-${id()}`}>
      <View class="min-h-11 flex-row flex-wrap items-center gap-2 py-1.5">
        <View class="flex-1 min-w-40 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-sm text-foreground">{modelName(props.model)}</Text>
            <If when={props.isDefault}><DefaultBadge testID={`provider-${id()}-default`} /></If>
          </View>
          <If when={modelFacts(props.model).length > 0}>
            <Text class="text-xs text-muted-foreground">{modelFacts(props.model).join(" · ")}</Text>
          </If>
        </View>
        <ResumeButton model={props.model} editor={props.editor} />
        <If when={props.model.executor}>
          <Switch
            testID={`provider-${id()}-enabled`}
            checked={props.model.effective.enabled}
            disabled={props.editor.saving()}
            accessibilityLabel={t("providers.useLabel", { name: props.model.label })}
            onChange={(on) => props.editor.save((view) => withEnabled(view, [id()], on))}
          />
        </If>
        <DropdownMenu
          testID={`provider-${id()}-menu`}
          align="end"
          trigger={
            <Button
              variant="ghost"
              testID={`provider-${id()}-more`}
              size="icon-sm"
              accessibilityLabel={t("providers.moreFor", { name: props.model.label })}
            >
              <Icon name="ellipsis" />
            </Button>
          }
        >
          <If when={props.model.coordinator !== undefined}>
            <DefaultMenuItem testID={`provider-${id()}-make-default`} model={props.model} checked={props.isDefault} editor={props.editor} />
          </If>
          <If when={props.model.executor}>
            <ModelMenuItems model={props.model} editor={props.editor} onNote={() => noting.set(true)} />
          </If>
        </DropdownMenu>
      </View>
      <If when={noting()}>
        <NoteEditor model={props.model} editor={props.editor} onClose={() => noting.set(false)} />
      </If>
    </View>
  );
}

/**
 * AI accounts › how work is handed out (ADR-064 D4): Automatic, or the owner's own order, whose list shows only then. Which
 * AIs take work, what each is for and the default one are on the AIs' own rows (`AgentsPanel.tsx`).
 */
export function ProvidersSection(props: { editor: ProvidersEditor }) {
  const readFailure = () => {
    const failure = providersView.error();
    return failure === undefined ? null : bridgeErrorText(failure);
  };
  const saving = () => props.editor.saving();
  return (
    <View testID="providers-section" class="gap-3">
      <If when={readFailure()}>
        {(message) => (
          <View role="alert" testID="providers-error" class="flex-row items-center gap-3">
            <Text class="flex-1 text-xs text-destructive">{t("providers.readFailed", { error: message() })}</Text>
            <Button testID="providers-retry" variant="outline" size="sm" loading={providersView.loading()} onPress={reloadProvidersView}>
              {t("common.retry")}
            </Button>
          </View>
        )}
      </If>
      <If when={providersView()}>
        {(view) => (
          <SettingsGroup>
            <Row testID="providers-order" label={t("providers.orderLabel")}>
              <Tabs
                value={ownerOrdered(view()) ? "manual" : "auto"}
                onValueChange={(value) => {
                  if (!saving() && (value === "manual") !== ownerOrdered(view())) props.editor.save((current) => withOrdering(current, value === "manual"));
                }}
              >
                <TabsList testID="providers-order-tabs" accessibilityLabel={t("providers.orderLabel")}>
                  <TabsTrigger testID="providers-order-auto" value="auto">{t("providers.orderAuto")}</TabsTrigger>
                  <TabsTrigger testID="providers-order-manual" value="manual">{t("providers.orderManual")}</TabsTrigger>
                </TabsList>
              </Tabs>
            </Row>
            <Each of={ownerOrdered(view()) ? orderedWorkers(view()) : []} key={(model) => model.id}>
              {(model, index) => (
                <Row testID={`provider-${model().id}-rank`} label={t("providers.rank", { rank: String(index() + 1), name: model().label })}>
                  <View class="flex-row items-center gap-2">
                    <Button
                      testID={`provider-${model().id}-up`}
                      variant="ghost"
                      size="icon-sm"
                      accessibilityLabel={t("providers.moveUp", { name: model().label })}
                      disabled={saving() || index() === 0}
                      onPress={() => props.editor.save((current) => moveWorker(current, model().id, -1))}
                    >
                      <Icon name="arrow-up" />
                    </Button>
                    <Button
                      testID={`provider-${model().id}-down`}
                      variant="ghost"
                      size="icon-sm"
                      accessibilityLabel={t("providers.moveDown", { name: model().label })}
                      disabled={saving() || index() === orderedWorkers(view()).length - 1}
                      onPress={() => props.editor.save((current) => moveWorker(current, model().id, 1))}
                    >
                      <Icon name="arrow-down" />
                    </Button>
                  </View>
                </Row>
              )}
            </Each>
          </SettingsGroup>
        )}
      </If>
    </View>
  );
}
