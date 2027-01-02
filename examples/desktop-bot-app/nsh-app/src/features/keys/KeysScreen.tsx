import { t } from "../../i18n.ts";
import { errorText } from "../../statusCopy.ts";
import type { ProviderStatus } from "../../../../src/custody/protocol.ts";
import type { PiModelApi, PiThinkingLevel, ProviderModelCapability } from "@byok-sdk/brain/provider-profile";
import {
  type ModelRouteChange,
  type ModelRouteContext,
  type ModelRouteDraft,
  type ModelRouteFieldError,
  type ModelRouteFieldView,
  type ModelRouteModelChoice,
  applyModelRouteChange,
  createModelRouteDraft,
  modelRouteContext,
  modelRouteView,
} from "../../../../src/keys/model-route.ts";
import { cleanup, computed, effect, signal, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import {
  refusalOf,
  runLocked,
  storedProfile,
  submitModelRoute,
  submitRemoveProvider,
  submitReplaceSecret,
  type Refusal,
  type SubmitOutcome,
} from "../../../../src/keys/submit.ts";
import { bridge, submitChange } from "../../bridge.ts";
import { boardView, shellStart, startShell } from "../../store.ts";
import { Section } from "../settings/SettingsLayout.tsx";
import { Badge, Button, Card, Checkbox, Collapsible, CollapsibleTrigger, Dialog, DialogFooter, DialogHeader, DialogTitle, Empty, EmptyHeader, EmptyTitle, Field, FieldError, FieldLabel, Input, Item, ItemContent, ItemDescription, ItemTitle, Icon, Select, Spinner, Textarea, Tooltip, type ToastNotify } from "../../ui/index.ts";

const CHOICE_KEYS: Readonly<Record<string, string>> = {
  "custom": "keys.choice.custom",
  "openai_compatible": "keys.choice.openai_compatible",
  "anthropic": "keys.choice.anthropic",
  "bearer": "keys.choice.bearer",
  "x_api_key": "keys.choice.x_api_key",
  "none": "keys.choice.none",
  "off": "keys.choice.off",
  "minimal": "keys.choice.minimal",
  "low": "keys.choice.low",
  "medium": "keys.choice.medium",
  "high": "keys.choice.high",
  "xhigh": "keys.choice.xhigh",
  "max": "keys.choice.max",
  "image-input": "keys.choice.image-input",
};

function choiceTitle(choice: { value: string; label?: string | null }): string {
  return Object.hasOwn(CHOICE_KEYS, choice.value) ? t(CHOICE_KEYS[choice.value]!) : choice.label ?? choice.value;
}

const CLEAR_CHOICE_VALUE = "__clear__";
const AUTO_THINKING_VALUE = "__auto__";
const MANUAL_MODEL_OPTION = "__manual__";
const DISPLAY_NAME_MAX = 100;

/**
 * The connection fields a catalog vendor fills in itself. They sit under Advanced, which opens while one carries an
 * error; a self-hosted (`custom`) endpoint shows them, since nothing fills them in there.
 */
const ADVANCED_FIELDS: ReadonlySet<ModelRouteFieldView["field"]> = new Set(["display_name", "adapter", "auth_mode", "base_url"]);

/**
 * A new profile's id: the provider id, numbered past the ids already stored, so a second account for the same
 * provider never upserts over the first (`Providers.put` replaces a profile with the same id). The user
 * never types it, and a stored profile keeps its own. No id while the stored list is unknown, which blocks Save.
 */
function allocateProfileRef(kind: string | null, statuses: readonly ProviderStatus[] | undefined): string {
  if (kind === null || statuses === undefined) {
    return "";
  }
  const taken = new Set(statuses.map((status) => status.profile_ref));
  let candidate = kind;
  for (let n = 2; taken.has(candidate); n += 1) {
    candidate = `${kind}-${n}`;
  }
  return candidate;
}

type Listed =
  | { readonly statuses: readonly ProviderStatus[]; readonly refusal?: undefined }
  | { readonly statuses?: undefined; readonly refusal: Refusal };

function formatFieldError(error: ModelRouteFieldError | null): string | null {
  if (error === null) {
    return null;
  }
  return t(`keys.error.${error.code}`);
}

function formatPiModelInitial(draft: ModelRouteDraft): string {
  if (draft.pi_model === null || draft.pi_model === undefined) {
    return "";
  }
  return JSON.stringify(draft.pi_model, null, 2);
}

function modelChoiceKey(value: string, api: PiModelApi): string {
  return `${api} ${value}`;
}

function buildContext(stored: ProviderStatus | null): ModelRouteContext {
  return modelRouteContext({
    stored: stored === null ? null : storedProfile(stored),
  });
}

function RefusalBanner(props: { testID: string; refusal: Refusal }) {
  const text = () => errorText(props.refusal.code);
  return (
    <View
      testID={props.testID}
      role="alert"
      accessible
      accessibilityLabel={text()}
      class="p-3 rounded-(--radius) border border-destructive bg-card gap-1"
    >
      <View class="flex-row items-center gap-2">
        <Badge variant="destructive" accessibilityLabel={t("keys.refused")}>!{t("keys.refused")}</Badge>
        <Text class="text-xs text-destructive flex-1">{text()}</Text>
      </View>
    </View>
  );
}

function ReceiptCard(props: { status: ProviderStatus }) {
  return (
    <View
      testID="keys-receipt"
      role="region"
      accessibilityLiveRegion="polite"
      accessible
      accessibilityLabel={t("keys.saved", { name: props.status.display_name })}
      class="p-3 rounded-(--radius) border border-success bg-card gap-2"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="flex-1 text-sm font-semibold text-foreground">
          {t("keys.saved", { name: props.status.display_name })}
        </Text>
        <Badge
          variant="outline"
          accessibilityLabel={props.status.secret_configured ? t("keys.keyStored") : t("keys.noKey")}
        >
          {props.status.secret_configured ? "✓" : "–"}
          {props.status.secret_configured ? t("keys.keyStored") : t("keys.noKey")}
        </Badge>
      </View>
      <Text class="text-xs text-muted-foreground">{props.status.model}</Text>
    </View>
  );
}

export interface KeysScreenProps {
  onNotify?: ToastNotify;
  /** The leading side of the header row: the page's breadcrumb. */
  leading?: JSX.Element;
}

/**
 * Settings › Agents › Pi API keys (Settings-PiKeys board): the header row (`leading`, the page's breadcrumb) with Reload
 * and Add key; the stored providers (`keys.list`) and the models Bots get from them (the store's shared `boardView`) on the
 * left; on the right the dynamic `src/keys/model-route.ts` provider form and stored-profile key replacement
 * (`keys.submit` with ADR-052 D2 Option A pre-bridge secret signal clearing).
 */
export function KeysScreen(props: KeysScreenProps) {
  const initialContext = buildContext(null);
  const initialDraft = createModelRouteDraft(initialContext);

  const listed = signal<Listed | undefined>(undefined);
  const editing = signal<ProviderStatus | null>(null);
  const context = signal<ModelRouteContext>(initialContext);
  const draft = signal<ModelRouteDraft>(initialDraft);
  const piModelText = signal(formatPiModelInitial(initialDraft));
  // A new profile's Name follows the provider and model until the user types one.
  const nameTouched = signal(false);
  const advancedOpen = signal(false);
  const replaceSecret = signal("");
  const outcome = signal<SubmitOutcome | undefined>(undefined);
  // Single section lock shared across initial load, Save, Replace key, Remove, Reload, and post-receipt reload.
  const busy = signal(true);
  // The Remove provider confirmation (#2840): open, and the refusal it shows.
  const removeOpen = signal(false);
  const removeError = signal<string | null>(null);
  let removeTrigger: ViewRef | undefined;
  let keepButton: ViewRef | undefined;
  cleanup(() => {
    removeTrigger = undefined;
    keepButton = undefined;
  });

  // After a failed Host start every keys.submit would refuse with host_exited; only Reload retries the start.
  const startFailed = () => shellStart().status === "failed";
  /** The provider and model titles the form shows, as a new profile's default Name. */
  const autoDisplayName = (current: ModelRouteDraft): string => {
    const fields = modelRouteView(current, context()).fields;
    const provider = fields
      .find((entry) => entry.field === "provider_kind")
      ?.choices?.find((choice) => choice.value === current.provider_kind);
    if (provider === undefined) {
      return "";
    }
    const model = (fields.find((entry) => entry.field === "model")?.choices as readonly ModelRouteModelChoice[] | null)
      ?.find((choice) => choice.value === current.model && choice.api === current.model_api);
    const modelTitle = model?.label ?? current.model.trim();
    const name = modelTitle === "" ? choiceTitle(provider) : `${choiceTitle(provider)} · ${modelTitle}`;
    return name.slice(0, DISPLAY_NAME_MAX).trimEnd();
  };
  /**
   * The draft the SDK validates and submits: a new profile gets its id and, until typed, its Name from the Host.
   * Computed once per change, as the view is: every field row reads them on each keystroke.
   */
  const routeDraft = computed((): ModelRouteDraft => {
    const current = draft();
    if (editing() !== null) {
      return current;
    }
    return {
      ...current,
      profile_ref: allocateProfileRef(current.provider_kind, listed()?.statuses),
      display_name: nameTouched() ? current.display_name : autoDisplayName(current),
    };
  });
  const view = computed(() => modelRouteView(routeDraft(), context()));
  const visibleFields = () => view().fields.filter((field) => field.visible && field.field !== "profile_ref");
  const isAdvanced = (field: ModelRouteFieldView) => {
    const kind = routeDraft().provider_kind;
    return ADVANCED_FIELDS.has(field.field) && kind !== null && kind !== "custom";
  };
  const mainFields = () =>
    visibleFields().filter((field) => !isAdvanced(field) && !(field.field === "display_name" && routeDraft().provider_kind === null));
  const advancedFields = () => visibleFields().filter(isAdvanced);
  // A field keeps its group while its value changes, so typing never remounts its control.
  const advancedShown = () => advancedOpen() || advancedFields().some((field) => field.error !== null);
  /** The level the SDK picks for the selected model when none is chosen: the draft re-resolved without a level. */
  const autoThinkingLevel = computed((): PiThinkingLevel | null => {
    const current = { ...routeDraft(), thinking_level: null };
    const change: ModelRouteChange = current.model_source === "manual"
      ? { field: "pi_model", value: current.pi_model }
      : { field: "model", value: current.model, ...(current.model_api === null ? {} : { api: current.model_api }) };
    return applyModelRouteChange(current, change, context()).thinking_level;
  });
  const formTitle = () => {
    const s = editing();
    return s === null ? t("keys.addProvider") : t("keys.editProvider", { name: s.display_name });
  };
  const replaceableStored = (): ProviderStatus | null => {
    const s = editing();
    return s !== null && s.auth_mode !== "none" ? s : null;
  };
  const receiptOutcome = (): ProviderStatus | null => {
    const o = outcome();
    return o && "receipt" in o ? o.receipt : null;
  };
  const refusalOutcome = (): Refusal | null => {
    const o = outcome();
    return o && "refusal" in o ? o.refusal : null;
  };

  const resetFormToStored = (nextStored: ProviderStatus | null, clearOutcome: boolean) => {
    const nextContext = buildContext(nextStored);
    const nextDraft = createModelRouteDraft(nextContext);
    editing.set(nextStored);
    context.set(nextContext);
    draft.set(nextDraft);
    nameTouched.set(false);
    piModelText.set(formatPiModelInitial(nextDraft));
    replaceSecret.set("");
    if (clearOutcome) {
      outcome.set(undefined);
    }
  };

  const applyFieldChange = (change: ModelRouteChange) => {
    if (change.field === "display_name") {
      // Keep even an empty edit while focused: NSH 0.12 immediately applies the
      // controlled value, and restoring the default here prevents replacing it.
      nameTouched.set(true);
    }
    const next = applyModelRouteChange(draft(), change, context());
    draft.set(next);
    if (change.field !== "pi_model" && next.pi_model === null && piModelText() !== "") {
      piModelText.set("");
    }
  };

  const loadList = async () => {
    try {
      const statuses = await bridge.call("keys.list", undefined);
      listed.set({ statuses });
    } catch (error) {
      listed.set({ refusal: refusalOf(error) });
    }
  };

  const reload = async () => {
    busy.set(true);
    try {
      await loadList();
    } finally {
      busy.set(false);
    }
  };

  const onOutcome = (next: SubmitOutcome) => {
    outcome.set(next);
    if ("receipt" in next) {
      resetFormToStored(null, false);
      props.onNotify?.("success", () => t("keys.saved", { name: next.receipt.display_name }));
    } else {
      props.onNotify?.("warning", () => t("keys.providerRefused"), () => errorText(next.refusal.code));
    }
  };

  const run = (work: () => Promise<SubmitOutcome>) =>
    runLocked((next) => busy.set(next), work, onOutcome, loadList);

  const submitRoute = () => {
    const currentView = view();
    if (!currentView.valid || busy() || startFailed()) {
      return;
    }
    const snapshotDraft = routeDraft();
    const snapshotContext = context();
    const snapshotStored = editing();
    void run(() =>
      submitModelRoute(
        snapshotDraft,
        snapshotContext,
        snapshotStored,
        (change) => submitChange(change),
        (clearedDraft) => draft.set(clearedDraft),
      ),
    );
  };

  const submitReplace = () => {
    const stored = editing();
    const typed = replaceSecret();
    if (!stored || typed === "" || busy() || startFailed()) {
      return;
    }
    // ADR-052 D2 Option A: clear reactive signal synchronously BEFORE handing secret across the bridge.
    replaceSecret.set("");
    void run(() =>
      submitReplaceSecret(stored.profile_ref, typed, (change) => submitChange(change)),
    );
  };

  /**
   * Removes the stored profile and its key through custody (#2840), under the section lock. A refusal stays in the
   * dialog; either way the list reloads, since custody may have removed the key before it refused.
   */
  const confirmRemove = () => {
    const stored = editing();
    if (!stored || busy() || startFailed()) {
      return;
    }
    removeError.set(null);
    busy.set(true);
    void (async () => {
      try {
        const removed = await submitRemoveProvider(stored.profile_ref, (change) => submitChange(change));
        if ("removed" in removed) {
          removeOpen.set(false);
          resetFormToStored(null, true);
          props.onNotify?.("success", () => t("keys.removed", { name: stored.display_name }));
        } else {
          removeError.set(errorText(removed.refusal.code));
        }
        await loadList();
      } finally {
        busy.set(false);
      }
    })();
  };

  // The first keys.list waits for the app-startup ByokShell.start; a failed start shows its coded
  // refusal, and only the Reload button tries the start again.
  effect(() => {
    const start = shellStart();
    untracked(() => {
      if (start.status === "started") {
        void reload();
      } else if (start.status === "failed") {
        listed.set({ refusal: refusalOf(start.error) });
        busy.set(false);
      } else {
        busy.set(true);
      }
    });
  });

  const onReload = () => {
    if (shellStart().status === "failed") {
      void startShell();
    } else {
      void reload();
    }
  };

  const boardViewRefusal = (): Refusal | null => {
    const err = boardView.error();
    return err ? refusalOf(err) : null;
  };

  const fieldViewFor = (fieldName: ModelRouteFieldView["field"]): ModelRouteFieldView | undefined =>
    view().fields.find((entry) => entry.field === fieldName);

  const renderFieldControl = (fieldName: ModelRouteFieldView["field"]) => {
    const getField = () => fieldViewFor(fieldName);

    switch (fieldName) {
      case "profile_ref":
      case "display_name":
      case "base_url":
        return (
          <Input
            testID={`keys-field-${fieldName}`}
            autoCorrect={false}
            value={routeDraft()[fieldName]}
            disabled={busy()}
            invalid={Boolean(getField()?.error)}
            accessibilityLabel={t(`keys.field.${fieldName}`)}
            onChange={(e) => applyFieldChange({ field: fieldName, value: e.value })}
            onBlur={fieldName === "display_name" ? () => {
              // A cleared Name hands back to the provider/model only when editing ends.
              if (editing() === null && draft().display_name === "") nameTouched.set(false);
            } : undefined}
          />
        );
      case "provider_kind":
      case "adapter":
      case "auth_mode":
      case "thinking_level": {
        // Thinking level offers Auto, the level the SDK picks for the model, in place of an empty choice.
        const isThinking = fieldName === "thinking_level";
        const emptyItem = () => {
          if (!isThinking) {
            return { value: CLEAR_CHOICE_VALUE, title: "—" };
          }
          const auto = autoThinkingLevel();
          return {
            value: AUTO_THINKING_VALUE,
            title: auto === null ? t("keys.choice.auto") : t("keys.choice.autoLevel", { level: choiceTitle({ value: auto }) }),
          };
        };
        const items = () => [
          emptyItem(),
          ...(getField()?.choices ?? []).map((choice) => ({
            value: choice.value,
            title: choiceTitle(choice),
          })),
        ];
        const selectedValue = () => {
          const val = getField()?.value;
          if (isThinking && (val === null || val === autoThinkingLevel())) {
            return AUTO_THINKING_VALUE;
          }
          return typeof val === "string" ? val : CLEAR_CHOICE_VALUE;
        };
        return (
          <Select
            testID={`keys-field-${fieldName}`}
            items={items()}
            value={selectedValue()}
            disabled={busy()}
            accessibilityLabel={t(`keys.field.${fieldName}`)}
            onValueChange={(value) => {
              const next = value === AUTO_THINKING_VALUE
                ? autoThinkingLevel()
                : value === null || value === CLEAR_CHOICE_VALUE ? null : value;
              applyFieldChange({ field: fieldName, value: next } as ModelRouteChange);
            }}
          />
        );
      }
      case "model": {
        const choices = () => (getField()?.choices ?? []) as readonly ModelRouteModelChoice[];
        const selectItems = () => [
          { value: MANUAL_MODEL_OPTION, title: t("keys.otherModel") },
          ...choices().map((choice) => ({
            value: modelChoiceKey(choice.value, choice.api),
            title: `${choice.label ?? choice.value} (${choice.api})`,
            disabled: choice.status !== "representable",
          })),
        ];
        const selectedKey = () => {
          const currentDraft = draft();
          const picked = choices().find(
            (choice) => choice.value === currentDraft.model && choice.api === currentDraft.model_api,
          );
          return picked ? modelChoiceKey(picked.value, picked.api) : MANUAL_MODEL_OPTION;
        };
        return (
          <View class="gap-2">
            <If when={choices().length > 0}>
              <Select
                testID="keys-field-model-select"
                items={selectItems()}
                value={selectedKey()}
                disabled={busy()}
                accessibilityLabel={t("keys.catalogModel")}
                onValueChange={(value) => {
                  const chosen = choices().find(
                    (choice) => modelChoiceKey(choice.value, choice.api) === value,
                  );
                  applyFieldChange(
                    chosen
                      ? { field: "model", value: chosen.value, api: chosen.api }
                      : { field: "model", value: "" },
                  );
                }}
              />
            </If>
            <Input
              testID="keys-field-model"
              autoCorrect={false}
              value={draft().model}
              disabled={busy()}
              invalid={Boolean(getField()?.error)}
              accessibilityLabel={t("keys.field.model")}
              onChange={(e) => applyFieldChange({ field: "model", value: e.value })}
            />
          </View>
        );
      }
      case "pi_model":
        return (
          <Textarea
            testID="keys-field-pi_model"
            autoCorrect={false}
            value={piModelText()}
            disabled={busy()}
            invalid={Boolean(getField()?.error)}
            accessibilityLabel={t("keys.field.pi_model")}
            placeholder='{"contextWindow": 131072, ...}'
            onChange={(e) => {
              piModelText.set(e.value);
              let parsed: unknown = e.value;
              try {
                parsed = JSON.parse(e.value);
              } catch {
                /* model-route reports pi_model_invalid on invalid JSON strings */
              }
              applyFieldChange({ field: "pi_model", value: parsed });
            }}
          />
        );
      case "capabilities": {
        const capValues = () => (getField()?.choices ?? []).map((choice) => choice.value);
        return (
          <View class="flex-row flex-wrap items-center gap-4">
            <Each of={capValues()} key={(cap) => cap}>
              {(cap) => {
                const capName = untracked(() => cap());
                return (
                  <Checkbox
                    testID={`keys-cap-${capName}`}
                    label={choiceTitle({ value: capName })}
                    disabled={busy()}
                    checked={draft().capabilities.includes(capName as ProviderModelCapability)}
                    onChange={(checked) => {
                      const currentCaps = draft().capabilities;
                      const value = checked
                        ? ([...currentCaps, capName as ProviderModelCapability] as readonly ProviderModelCapability[])
                        : currentCaps.filter((item) => item !== capName);
                      applyFieldChange({ field: "capabilities", value });
                    }}
                  />
                );
              }}
            </Each>
          </View>
        );
      }
      case "secret": {
        const typedSecret = () => {
          const sec = draft().secret;
          return typeof sec === "object" ? sec.replace : "";
        };
        return (
          <Input
            testID="keys-field-secret"
            value={typedSecret()}
            disabled={busy()}
            invalid={Boolean(getField()?.error)}
            placeholder="sk-..."
            accessibilityLabel={t("keys.field.secret")}
            onChange={(e) =>
              applyFieldChange({
                field: "secret",
                value: e.value === "" ? "none" : { replace: e.value },
              })
            }
            onSubmit={submitRoute}
            type="password"
          />
        );
      }
    }
  };

  const renderFieldRow = (field: () => ModelRouteFieldView) => {
    // Capture invariant row field name once so draft() keystrokes update props in place
    // instead of remounting the native control and dropping keyboard focus.
    const fieldName = untracked(() => field().field);
    return (
      <Field>
        <FieldLabel required={field().required}>{t(`keys.field.${fieldName}`)}</FieldLabel>
        {renderFieldControl(fieldName)}
        <FieldError>{formatFieldError(field().error)}</FieldError>
      </Field>
    );
  };

  return (
    <View testID="keys-screen" class="gap-6">
      <View testID="keys-stored-header" class="flex-row flex-wrap items-center justify-between gap-3">
        <View class="flex-1 min-w-48">{props.leading}</View>
        <View class="flex-row items-center gap-2">
          <Button
            testID="keys-reload-btn"
            variant="outline"
            size="sm"
            loading={busy()}
            onPress={onReload}
          >
            {t("keys.reload")}
          </Button>
          <Button
            testID="keys-new-btn"
            size="sm"
            disabled={busy()}
            onPress={() => resetFormToStored(null, true)}
          >
            {t("keys.newProvider")}
          </Button>
        </View>
      </View>

      <View class="flex-row flex-wrap items-start gap-6">
        <View class="w-64 shrink-0 gap-6">
          {/* Stored Provider Profiles */}
          <Section kind="card" title={t("keys.stored")}>
            <View class="p-1 gap-0.5">
              <If when={listed() === undefined}>
                <Spinner label={t("keys.loading")} />
              </If>
              <If when={listed()?.refusal}>
                {(refusal) => <RefusalBanner testID="keys-list-refusal" refusal={refusal()} />}
              </If>
              <If when={listed()?.statuses}>
                {(statuses) => (
                  <If
                    when={statuses().length > 0}
                    else={
                      <Empty>
                        <EmptyHeader>
                          <EmptyTitle>{t("keys.empty")}</EmptyTitle>
                        </EmptyHeader>
                      </Empty>
                    }
                  >
                    <View role="list" accessibilityLabel={t("keys.stored")} class="gap-0.5">
                      <Each of={statuses()} key={(status) => status.profile_ref}>
                        {(status) => {
                          const isSelected = () => editing()?.profile_ref === status().profile_ref;
                          const keyLabel = () =>
                            status().auth_mode === "none"
                              ? t("keys.noKeyNeeded")
                              : status().secret_configured
                                ? t("keys.keyStoredShort")
                                : t("keys.noKeyStored");
                          // Its badges sit under the name: beside it they would leave the narrow providers column
                          // (840 pt windows, #3020) no room for the name.
                          return (
                            <Item
                              size="sm"
                              testID={`keys-stored-${status().profile_ref}`}
                              selected={isSelected()}
                              disabled={busy()}
                              accessibilityLabel={`${status().display_name} (${status().profile_ref}), ${keyLabel()}`}
                              onPress={() => resetFormToStored(status(), true)}
                              class="px-3 py-2"
                            >
                              <ItemContent class="gap-0.5">
                                <ItemTitle>{`${status().display_name} (${status().profile_ref})`}</ItemTitle>
                                <If when={`${status().provider_kind} • ${status().model}`}>
                                  <ItemDescription>{`${status().provider_kind} • ${status().model}`}</ItemDescription>
                                </If>
                                <View class="flex-row flex-wrap gap-1 pt-1">
                                  <Badge
                                    variant={status().secret_configured || status().auth_mode === "none" ? "ghost" : "warning"}
                                    accessibilityLabel={keyLabel()}
                                  >
                                    {status().secret_configured ? "✓" : status().auth_mode === "none" ? "–" : "▲"}
                                    {keyLabel()}
                                  </Badge>
                                  <If when={status().configuration_pending}>
                                    <Badge variant="warning" accessibilityLabel={t("keys.pendingKey")}>!{t("keys.pendingKey")}</Badge>
                                  </If>
                                </View>
                              </ItemContent>
                            </Item>
                          );
                        }}
                      </Each>
                    </View>
                  </If>
                )}
              </If>
            </View>
          </Section>

          {/* Host-Projected Bot Models */}
          <View class="gap-1.5">
            <View testID="keys-models-header" class="flex-row items-center justify-between gap-2 px-4">
              <Text role="header" accessibilityLevel={2} class="text-xs flex-1 min-w-0 font-semibold text-muted-foreground">
                {t("keys.models")}
              </Text>
              {/* An icon button, so the heading keeps one line in the narrow column (840 pt windows, #3020). */}
              <Tooltip content={t("keys.refreshModels")} placement="bottom">
                <Button
                  testID="keys-models-refresh-btn"
                  variant="ghost"
                  size="icon-sm"
                  accessibilityLabel={t("keys.refreshModels")}
                  loading={boardView.loading()}
                  onPress={() => boardView.refetch()}
                >
                  <Icon name="refresh-cw" />
                </Button>
              </Tooltip>
            </View>
            <Card size="xs" class="gap-0.5">
              <If when={boardView.loading() && boardView() === undefined}>
                <Spinner label={t("keys.modelsLoading")} />
              </If>
              <If when={boardViewRefusal()}>
                {(refusal) => <RefusalBanner testID="keys-models-refusal" refusal={refusal()} />}
              </If>
              <If when={boardView()}>
                {(data) => (
                  <If
                    when={data().models.length > 0}
                    else={
                      <Empty>
                        <EmptyHeader>
                          <EmptyTitle>{t("keys.modelsEmpty")}</EmptyTitle>
                        </EmptyHeader>
                      </Empty>
                    }
                  >
                    <View role="list" accessibilityLabel={t("keys.models")} class="gap-0.5">
                      <Each of={data().models} key={(model) => model.id}>
                        {(model) => (
                          <Item
                            size="sm"
                            testID={`keys-bot-model-${model().id}`}
                            accessibilityLabel={model().label}
                            class="px-3 py-2"
                          >
                            <ItemContent class="gap-0.5">
                              <ItemTitle>{model().label}</ItemTitle>
                              <If when={model().id}>
                                <ItemDescription>{model().id}</ItemDescription>
                              </If>
                            </ItemContent>
                          </Item>
                        )}
                      </Each>
                    </View>
                  </If>
                )}
              </If>
            </Card>
          </View>
        </View>

        <View class="flex-1 min-w-72 gap-4">
          {/* Model Route Configuration Form */}
          <Text role="header" accessibilityLevel={2} class="text-lg font-semibold text-foreground">{formTitle()}</Text>
          <Card size="sm" class="gap-3">
            <Each of={mainFields()} key={(field) => field.field}>
              {renderFieldRow}
            </Each>
            <If when={advancedFields().length > 0}>
              <Collapsible
                testID="keys-advanced"
                open={advancedShown()}
                trigger={
                  <CollapsibleTrigger
                    testID="keys-advanced-toggle"
                    open={advancedShown()}
                    onOpenChange={(open) => advancedOpen.set(open)}
                  >
                    {t("keys.advanced")}
                  </CollapsibleTrigger>
                }
              >
                <View class="gap-3 pt-2">
                  <Each of={advancedFields()} key={(field) => field.field}>
                    {renderFieldRow}
                  </Each>
                </View>
              </Collapsible>
            </If>
          </Card>
          <View class="flex-row justify-end">
            <Button
              testID="keys-save-btn"
              loading={busy()}
              disabled={busy() || startFailed() || !view().valid}
              onPress={submitRoute}
            >
              {t("common.save")}
            </Button>
          </View>

          {/* Replace Key Form (stored profile with credential auth) */}
          <If when={replaceableStored()}>
            {(stored) => (
              <Section
                kind="card"
                title={t("keys.replaceTitle", { name: stored().display_name })}
              >
                <View class="p-4">
                  <Field>
                    <FieldLabel required>{t("keys.newKey")}</FieldLabel>
                    <View class="flex-row items-center gap-2">
                      <View class="flex-1">
                        <Input
                          testID="keys-replace-secret"
                          value={replaceSecret()}
                          disabled={busy()}
                          placeholder="sk-..."
                          accessibilityLabel={t("keys.newKey")}
                          onChange={(e) => replaceSecret.set(e.value)}
                          onSubmit={submitReplace}
                          type="password"
                        />
                      </View>
                      <Button
                        testID="keys-replace-submit"
                        variant="secondary"
                        loading={busy()}
                        disabled={busy() || startFailed() || replaceSecret() === ""}
                        onPress={submitReplace}
                      >
                        {t("keys.replace")}
                      </Button>
                    </View>
                  </Field>
                </View>
              </Section>
            )}
          </If>

          {/* Remove the stored profile and its key (#2840) */}
          <If when={editing()}>
            {(stored) => (
              <Section
                kind="card"
                testID="keys-remove-section"
                title={t("keys.removeSection")}
              >
                <View class="flex-row justify-end p-4">
                  <Button
                    testID="keys-remove-btn"
                    variant="destructive"
                    disabled={busy() || startFailed()}
                    hasPopup
                    ref={(node) => {
                      removeTrigger = node;
                    }}
                    onPress={() => {
                      removeError.set(null);
                      removeOpen.set(true);
                    }}
                  >
                    {t("keys.remove")}
                  </Button>
                </View>
                <Dialog
                  testID="keys-remove-dialog"
                  role="alertdialog"
                  open={removeOpen()}
                  onOpenChange={(open) => {
                    if (!open && !busy()) removeOpen.set(false);
                  }}
                  initialFocusRef={() => keepButton}
                  onReturnFocus={() => removeTrigger?.focus()}
                >
                  <DialogHeader>
                    <DialogTitle>{t("keys.removeTitle", { name: stored().display_name })}</DialogTitle>
                  </DialogHeader>
                  <If when={removeError()}>
                    <View role="alert" testID="keys-remove-error">
                      <Text class="text-xs text-destructive">{removeError()}</Text>
                    </View>
                  </If>
                  <DialogFooter>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Button
                        testID="keys-remove-keep"
                        variant="outline"
                        disabled={busy()}
                        ref={(node) => {
                          keepButton = node;
                        }}
                        onPress={() => removeOpen.set(false)}
                      >
                        {t("keys.keep")}
                      </Button>
                      <Button
                        testID="keys-remove-confirm"
                        variant="destructive"
                        loading={busy()}
                        disabled={busy()}
                        onPress={confirmRemove}
                      >
                        {t("keys.removeConfirm")}
                      </Button>
                    </View>
                  </DialogFooter>
                </Dialog>
              </Section>
            )}
          </If>

          {/* Custody Submission Receipt or Refusal */}
          <If when={receiptOutcome()}>
            {(receipt) => <ReceiptCard status={receipt()} />}
          </If>
          <If when={refusalOutcome()}>
            {(refusal) => <RefusalBanner testID="keys-refusal" refusal={refusal()} />}
          </If>
        </View>
      </View>
    </View>
  );
}
