import brand, { firstRunRoleIds, rolePreset } from "../../../../brand.config.ts";
import { appLocale, t } from "../../i18n.ts";
import { batch, cleanup, computed, resource, signal, Text, View } from "nsh";
import type { ModelChoice } from "../../../../src/host/conversation/catalog.ts";
import type { BrainView } from "../../../../src/host/settings/types.ts";
import type { BotProfile } from "../../../../src/host/store/types.ts";
import { bridge } from "../../bridge.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  boardView,
  connectView,
  providersView,
  saveProviders,
  dismissOnboarding,
  hostReady,
  openBots,
  openSettings,
  readConnectView,
  readDevice,
  reloadBoardView,
  saveBot,
  selectBot,
  setOnboardingHeld,
} from "../../store.ts";
import { choiceAvailability } from "../conversation/availability.ts";
import { createCommand } from "../conversation/command.ts";
import { AccountSection } from "../settings/AccountSection.tsx";
import { brainStatus, type BrainStatusMeta } from "../settings/runtimeStatus.ts";
import type { ModelProfileOverlay, ProviderConfiguration, ProvidersView } from "../../../../src/bridge/domains/settings.ts";
import { Badge, Button, Checkbox, Icon, Spinner, SERIF } from "../../ui/index.ts";

export interface OnboardingCliEntry {
  readonly choice: ModelChoice;
  readonly brain: BrainView;
  readonly status: BrainStatusMeta;
  readonly selectable: boolean;
}

/**
 * Projects detected non-Pi CLI models in `#2546` catalog order for first-run onboarding:
 * - omits Pi (offered as its own "Pi with your own key" row) and key-profile entries
 * - omits not-installed and unreported brains
 * - disables signed-out, version-blocked, check-timed-out, and can't-run entries
 */
export function buildOnboardingCliEntries(
  models: readonly ModelChoice[],
  brains: readonly BrainView[],
): readonly OnboardingCliEntry[] {
  const entries: OnboardingCliEntry[] = [];
  for (const choice of models) {
    if (choice.keyProfile || choice.brain === "pi") {
      continue;
    }
    const brain = brains.find((view) => view.id === choice.brain);
    if (brain === undefined || brain.outcome === "not-found") {
      continue;
    }
    const status = brainStatus(brain);
    // Signed-out models are disabled here as in the Bot sheet (#2699); availability.ts no longer selects them either.
    const selectable = choiceAvailability(choice, brains).selectable && status.key !== "signed-out";
    entries.push({ choice, brain, status, selectable });
  }
  return entries;
}

/**
 * A model whose `enabled: false` overlay was written by this onboarding flow, with its brain and pre-flow `enabled`
 * state (`true` or absent) so a retry that re-selects the brain restores only this flow's disable.
 */
export interface OnboardingDisabledModel {
  readonly brain: string;
  readonly priorEnabled: true | undefined;
}

/** Result of reconciling `ProvidersView` overlays against the brains currently left unticked in onboarding. */
export interface ReconciledOnboardingProviders {
  readonly configuration: ProviderConfiguration;
  readonly disabled: ReadonlyMap<string, OnboardingDisabledModel>;
  readonly changed: boolean;
}

function ownOverlay(
  overlays: Readonly<Record<string, ModelProfileOverlay>>,
  id: string,
): ModelProfileOverlay | undefined {
  return Object.hasOwn(overlays, id) ? overlays[id] : undefined;
}

/**
 * Reconciles `view` against the brains left unticked (`left`) on a first-run submit or retry:
 * - disables currently enabled models of brains in `left`, recording their pre-flow `enabled` state
 * - reverts only models previously disabled by this flow (`previouslyDisabled`) whose brain is no longer in `left`
 * - leaves pre-existing user disables and unrelated overlays untouched
 */
export function reconcileOnboardingProviders(
  view: ProvidersView,
  left: ReadonlySet<string>,
  previouslyDisabled: ReadonlyMap<string, OnboardingDisabledModel> = new Map(),
): ReconciledOnboardingProviders {
  const overlays: Record<string, ModelProfileOverlay> = { ...view.configuration.overlays };
  const disabled = new Map(previouslyDisabled);
  let changed = false;

  for (const [modelId, record] of previouslyDisabled) {
    if (left.has(record.brain)) continue;
    disabled.delete(modelId);
    const current = ownOverlay(overlays, modelId);
    if (current?.enabled !== false) continue;
    changed = true;
    if (record.priorEnabled === true) {
      overlays[modelId] = { ...current, enabled: true };
    } else {
      const { enabled: _removed, ...rest } = current;
      if (Object.keys(rest).length > 0) overlays[modelId] = rest;
      else delete overlays[modelId];
    }
  }

  for (const model of view.models) {
    if (!left.has(model.brain)) continue;
    const current = ownOverlay(overlays, model.id);
    if (current?.enabled === false) continue;
    if (!disabled.has(model.id)) {
      disabled.set(model.id, { brain: model.brain, priorEnabled: current?.enabled === true ? true : undefined });
    }
    overlays[model.id] = { ...current, enabled: false };
    changed = true;
  }

  return {
    configuration: changed ? { ...view.configuration, overlays } : view.configuration,
    disabled,
    changed,
  };
}

/**
 * First run (FirstRun board, #2984; Mira-style picks, owner 2026-12-11): "Choose where your Bots run" lists the agents
 * installed on this device (from `settings.device`). Each ready agent has a box, ticked to start, and one of the ticked
 * ones is the default the first Bots run on; an agent left unticked is switched off for the Bots. Signed-out and otherwise
 * unusable agents stay listed but disabled with their status; Check again re-reads with a sign-in probe. Continue seeds the
 * presets named by `brand.firstRun` in brand order (stable Bot ids per mount so retries never duplicate). Below, two ways
 * that skip the Bots for now: your own API key, or a setup from cc-switch or Magpie, both in Settings › AI accounts. When
 * the build composes a product account, a skippable sign-in step follows the Bots.
 */
export function OnboardingScreen() {
  // Stable per-preset ids drawn once per mount so a retried Continue after a refusal saves the same profiles and never duplicates.
  const botIdsByRole = new Map<string, string>();
  const fallbackBotId = crypto.randomUUID();
  // Models disabled by this onboarding mount, kept across retries so re-selecting an agent reverts only this flow's writes.
  let disabledByFlow: ReadonlyMap<string, OnboardingDisabledModel> = new Map();
  const botIdForRole = (roleId: string): string => {
    let id = botIdsByRole.get(roleId);
    if (id === undefined) {
      id = crypto.randomUUID();
      botIdsByRole.set(roleId, id);
    }
    return id;
  };

  const preferredChoice = signal<string | null>(null);
  const step = signal<"agents" | "account">("agents");
  const createdFirstBotId = signal<string | null>(null);
  const checkingAccount = signal(false);
  const accountLookupError = signal<string | null>(null);
  const saveCommand = createCommand();
  const busy = () => saveCommand.busy() || checkingAccount();
  let mounted = true;
  cleanup(() => {
    mounted = false;
    setOnboardingHeld(false);
  });

  const deviceReads = signal(0);
  // Consumed once by the read that Check again triggers, so a Host restart while mounted gets the default read.
  let pendingCheckAuth = false;
  const activeCheckAuth = signal(false);
  const device = resource(
    () => (hostReady() ? deviceReads() : false),
    async () => {
      const checkAuth = pendingCheckAuth;
      pendingCheckAuth = false;
      activeCheckAuth.set(checkAuth);
      return await readDevice(checkAuth ? { checkAuth: true } : undefined);
    },
  );
  const checkingAuth = computed(() => device.loading() && activeCheckAuth());
  const deviceFailure = () => {
    const error = device.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  const checkAgain = () => {
    if (!hostReady() || device.loading()) {
      return;
    }
    pendingCheckAuth = true;
    deviceReads.update((n) => n + 1);
  };

  const cliEntries = computed<readonly OnboardingCliEntry[]>(() => {
    const currentDevice = device();
    const models = boardView()?.models;
    if (currentDevice === undefined || models === undefined) {
      return [];
    }
    return buildOnboardingCliEntries(models, currentDevice.brains);
  });

  // The user's choice while it stays selectable; else the first selectable CLI, re-aligned after Check again.
  // Pi is chosen only by the user, so a device with no ready CLI starts with nothing chosen.
  // The agents the owner unticked; every other ready agent is used.
  const unticked = signal<ReadonlySet<string>>(new Set());
  const used = (entry: OnboardingCliEntry) => entry.selectable && !unticked().has(entry.choice.id);
  const selected = computed<string | null>(() => {
    const preferred = preferredChoice();
    const entries = cliEntries();
    const match = entries.find((entry) => entry.choice.id === preferred && used(entry)) ?? entries.find(used);
    return match?.choice.id ?? null;
  });
  const tick = (id: string, on: boolean) => {
    const next = new Set(unticked());
    if (on) next.delete(id);
    else next.add(id);
    unticked.set(next);
  };
  const selectedEntry = () => cliEntries().find((entry) => entry.choice.id === selected());

  const continueLabel = () => {
    const entry = selectedEntry();
    return entry === undefined ? t("onboarding.continue") : t("onboarding.continueWith", { agent: entry.choice.label });
  };

  const finishOnboarding = (firstBotId: string | null) => {
    batch(() => {
      if (firstBotId !== null) selectBot(firstBotId);
      reloadBoardView();
      dismissOnboarding();
      openBots();
    });
  };

  const buildProfiles = (entry: OnboardingCliEntry): readonly BotProfile[] => {
    const roles = boardView()?.roles ?? [];
    if (roles.length === 0) {
      return [
        {
          id: fallbackBotId,
          name: entry.choice.label,
          role: t("onboarding.fallbackRole"),
          persona: t("onboarding.fallbackPersona"),
          model: entry.choice.id,
        },
      ];
    }
    const locale = appLocale();
    return firstRunRoleIds(roles, brand.firstRun).map((roleId) => {
      const preset = rolePreset(roleId, locale);
      return {
        id: botIdForRole(roleId),
        name: preset.label,
        role: preset.role,
        persona: preset.persona,
        model: entry.choice.id,
        preset: roleId,
      };
    });
  };

  const createFirstBots = async (entry: OnboardingCliEntry) => {
    // Hold first run mounted across the whole batch (and any retry on failure) so a Host hint after Bot #1 cannot unmount us.
    setOnboardingHeld(true);
    const profiles = buildProfiles(entry);
    const left = new Set(cliEntries().filter((candidate) => candidate.selectable && !used(candidate)).map((candidate) => candidate.choice.brain));
    const saved = await saveCommand.run(async () => {
      if (left.size > 0 || disabledByFlow.size > 0) {
        const view = providersView() ?? (await bridge.call("settings.providers", undefined));
        if (view) {
          const reconciled = reconcileOnboardingProviders(view, left, disabledByFlow);
          if (reconciled.changed) {
            await saveProviders(reconciled.configuration);
          }
          disabledByFlow = reconciled.disabled;
        }
      }
      for (const profile of profiles) {
        await saveBot({ ...profile, autonomy: "auto" });
      }
    });
    if (!saved) return;
    if (!mounted) {
      reloadBoardView();
      return;
    }
    const firstBotId = profiles[0]?.id ?? null;
    const existing = connectView();
    if (existing !== undefined) {
      if (existing.account !== null) {
        batch(() => {
          createdFirstBotId.set(firstBotId);
          accountLookupError.set(null);
          step.set("account");
        });
        return;
      }
      finishOnboarding(firstBotId);
      return;
    }

    // Account discovery runs separately from Bot persistence so an account lookup error never blocks entering the app.
    checkingAccount.set(true);
    try {
      const connect = await readConnectView();
      if (!mounted) {
        reloadBoardView();
        return;
      }
      if (connect.account !== null) {
        batch(() => {
          createdFirstBotId.set(firstBotId);
          accountLookupError.set(null);
          step.set("account");
        });
        return;
      }
      finishOnboarding(firstBotId);
    } catch (error) {
      if (!mounted) {
        reloadBoardView();
        return;
      }
      batch(() => {
        createdFirstBotId.set(firstBotId);
        accountLookupError.set(bridgeErrorText(error));
        step.set("account");
      });
    } finally {
      checkingAccount.set(false);
    }
  };

  const retryAccountLookup = async () => {
    if (checkingAccount()) return;
    checkingAccount.set(true);
    accountLookupError.set(null);
    try {
      const connect = await readConnectView();
      if (!mounted) return;
      if (connect.account === null) {
        finishOnboarding(createdFirstBotId());
      }
    } catch (error) {
      if (!mounted) return;
      accountLookupError.set(bridgeErrorText(error));
    } finally {
      checkingAccount.set(false);
    }
  };

  const handleContinue = () => {
    if (busy()) {
      return;
    }
    const entry = selectedEntry();
    if (entry !== undefined && !device.loading()) {
      void createFirstBots(entry);
    }
  };

  const continueDisabled = () => busy() || selected() === null || !hostReady() || device.loading();

  /** Your own API key, or a setup from cc-switch or Magpie: set up in Settings, and the Bots come later. */
  const elsewhere = (page: "agents" | "agents/pi") => {
    if (busy()) return;
    batch(() => {
      dismissOnboarding();
      openSettings(page);
    });
  };

  const accountError = () => {
    if (connectView()?.account) return null;
    const explicit = accountLookupError();
    if (explicit !== null) return explicit;
    const error = connectView.error();
    return error === undefined ? null : bridgeErrorText(error);
  };

  return (
    <View testID="onboarding-screen" class="w-full max-w-lg gap-5">
      <If
        when={step() === "account"}
        else={
          <>
            <Text role="header" accessibilityLevel={1} class={`${SERIF} text-xl font-semibold text-foreground text-center`}>
              {t("onboarding.title")}
            </Text>

            <If when={device() === undefined && deviceFailure() === null}>
              <View testID="onboarding-loading" class="items-center py-4">
                <Spinner label={t("onboarding.checking")} />
              </View>
            </If>

            <If when={deviceFailure()}>
              {(message) => (
                <View role="alert" testID="onboarding-device-error">
                  <Text class="text-xs text-destructive">{t("onboarding.checkError", { error: message() })}</Text>
                </View>
              )}
            </If>

            <View testID="onboarding-agents" role="list" accessibilityLabel={t("onboarding.agents")} class="rounded-lg border border-border p-1">
              <Each of={cliEntries()} key={(entry) => entry.choice.id}>
                {(entry) => (
                  <View class="flex-row items-center gap-3 rounded-md px-3 py-2">
                    <Checkbox
                      testID={`onboarding-cli-${entry().choice.id}`}
                      checked={used(entry())}
                      disabled={!entry().selectable || busy()}
                      accessibilityLabel={`${entry().choice.label}, ${entry().status.label}`}
                      onChange={(on) => tick(entry().choice.id, on)}
                    />
                    <Text class="min-w-0 flex-1 text-sm font-medium leading-snug text-foreground">{entry().choice.label}</Text>
                    <Badge testID={`onboarding-cli-${entry().choice.id}-status`} variant={entry().status.variant} accessibilityLabel={entry().status.label}>
                      {entry().status.symbol}
                      {entry().status.label}
                    </Badge>
                    <If when={used(entry())}>
                      <If
                        when={selected() === entry().choice.id}
                        else={
                          <Button
                            testID={`onboarding-cli-${entry().choice.id}-default`}
                            variant="ghost"
                            size="xs"
                            disabled={busy()}
                            onPress={() => preferredChoice.set(entry().choice.id)}
                          >
                            {t("onboarding.makeDefault")}
                          </Button>
                        }
                      >
                        <Badge testID={`onboarding-cli-${entry().choice.id}-is-default`}>{t("onboarding.default")}</Badge>
                      </If>
                    </If>
                  </View>
                )}
              </Each>
            </View>

            <If when={device() !== undefined && cliEntries().every((entry) => !entry.selectable)}>
              <Text testID="onboarding-no-selectable" class="text-xs text-muted-foreground">
                {cliEntries().length === 0 ? t("onboarding.noneInstalled") : t("onboarding.noneReady")}
              </Text>
            </If>

            <View class="flex-row justify-end">
              <Button
                testID="onboarding-check-again"
                variant="secondary"
                size="sm"
                loading={checkingAuth()}
                disabled={!hostReady() || device.loading() || busy()}
                onPress={checkAgain}
              >
                {t("common.checkAgain")}
              </Button>
            </View>

            <If when={saveCommand.error()}>
              {(message) => (
                <View role="alert" testID="onboarding-save-error">
                  <Text class="text-xs text-destructive">{message()}</Text>
                </View>
              )}
            </If>

            <Button
              testID="onboarding-continue"
              size="lg"
              loading={busy()}
              disabled={continueDisabled()}
              onPress={handleContinue}
            >
              {continueLabel()}
            </Button>

            <View testID="onboarding-other-ways" class="gap-1 border-t border-border pt-3">
              <Text class="text-xs text-muted-foreground">{t("onboarding.otherWays")}</Text>
              <Button testID="onboarding-pi-key" variant="ghost" size="sm" class="justify-start" disabled={busy()} onPress={() => elsewhere("agents/pi")}>
                <Icon name="key-round" />
                {t("onboarding.piWithKey")}
              </Button>
              <Button testID="onboarding-import" variant="ghost" size="sm" class="justify-start" disabled={busy()} onPress={() => elsewhere("agents")}>
                <Icon name="arrow-down" />
                {t("onboarding.import")}
              </Button>
            </View>

          </>
        }
      >
        <View testID="onboarding-account-step" class="gap-5">
          <If when={connectView()?.account}>
            {(account) => (
              <>
                <Text role="header" accessibilityLevel={1} class={`${SERIF} text-xl font-semibold text-foreground text-center`}>
                  {t("onboarding.account.title", { product: account().label })}
                </Text>
                <AccountSection account={account()} />
              </>
            )}
          </If>
          <If when={accountError()}>
            {(message) => (
              <View role="alert" testID="onboarding-account-error" class="flex-row items-center gap-3">
                <Text class="flex-1 text-xs text-destructive">{t("connect.unavailable", { error: message() })}</Text>
                <Button
                  testID="onboarding-account-retry"
                  variant="outline"
                  size="sm"
                  loading={checkingAccount()}
                  onPress={() => void retryAccountLookup()}
                >
                  {t("common.retry")}
                </Button>
              </View>
            )}
          </If>
          <If
            when={connectView()?.account?.status.state === "connected"}
            else={
              <Button
                testID="onboarding-account-skip"
                variant="outline"
                size="lg"
                onPress={() => finishOnboarding(createdFirstBotId())}
              >
                {t("onboarding.account.skip")}
              </Button>
            }
          >
            <Button
              testID="onboarding-account-finish"
              size="lg"
              onPress={() => finishOnboarding(createdFirstBotId())}
            >
              {t("onboarding.continue")}
            </Button>
          </If>
        </View>
      </If>
    </View>
  );
}
