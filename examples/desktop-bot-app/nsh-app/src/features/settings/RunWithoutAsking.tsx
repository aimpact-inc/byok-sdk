import { effect, signal, Text, View, type ViewRef } from "nsh";
import { t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  boardView, hostReady, isQuitting, openSettings, route, runWithoutAsking, setRunWithoutAsking, showOnboarding, updateView,
} from "../../store.ts";
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Switch } from "../../ui/index.ts";
import { Row } from "./SettingsLayout.tsx";

/** Saves the owner's answer; resolves with what to show when it was not saved, else `null`. */
async function save(enabled: boolean): Promise<string | null> {
  try {
    await setRunWithoutAsking(enabled);
    return null;
  } catch (cause) {
    return t("effects.settings.changeError", { error: bridgeErrorText(cause) });
  }
}

/** The way to the switch from work that waits or ended because no Bot may work without asking (`reason` is K8's or the device's code). */
export function RunWithoutAskingLink(props: { testID: string; reason: string | undefined }) {
  return (
    <If when={props.reason === "tool_authorization_unsupported"}>
      <View class="items-start">
        <Button testID={props.testID} variant="outline" size="sm" onPress={() => openSettings("abilities")}>
          {t("conversation.end.openAbilities")}
        </Button>
      </View>
    </If>
  );
}

/** What the yes means, asked before it counts. Escape and the close button are the no, where the focus starts. */
function ConsentDialog(props: { testID: string; open: boolean; no: string; onNo: () => void; onYes: () => void; onReturnFocus?: () => void }) {
  const saving = signal(false);
  const error = signal<string | null>(null);
  let noButton: ViewRef | undefined;
  /** The AIs of this app that never ask: they take no task without the yes. */
  const waiting = () => (boardView()?.models ?? []).filter((model) => model.onlyWithoutAsking === true);
  const yes = async () => {
    saving.set(true);
    error.set(null);
    const failure = await save(true);
    saving.set(false);
    if (failure === null) props.onYes();
    else error.set(failure);
  };
  const no = () => {
    if (saving()) return;
    error.set(null);
    props.onNo();
  };
  return (
    <Dialog
      testID={props.testID}
      role="alertdialog"
      closeOnBackdropPress={false}
      open={props.open}
      onOpenChange={(open) => {
        if (!open) no();
      }}
      initialFocusRef={() => noButton}
      onReturnFocus={() => props.onReturnFocus?.()}
    >
      <DialogHeader>
        <DialogTitle>{t("abilities.alone.confirmTitle")}</DialogTitle>
        <DialogDescription>{t("abilities.alone.on")}</DialogDescription>
      </DialogHeader>
      <DialogBody class="gap-2">
        <Text class="text-sm text-muted-foreground">{t("abilities.alone.off")}</Text>
        <Each of={waiting()} key={(model) => model.id}>
          {(model) => <Text class="text-sm text-muted-foreground">{t("abilities.alone.waits", { ai: model().label })}</Text>}
        </Each>
        <Text class="text-sm text-muted-foreground">{t("abilities.alone.tools")}</Text>
        <Text class="text-sm text-muted-foreground">{t("abilities.alone.builtIn")}</Text>
        <If when={error()}>
          {(message) => (
            <View testID={`${props.testID}-error`} role="alert">
              <Text class="text-xs text-destructive">{message()}</Text>
            </View>
          )}
        </If>
      </DialogBody>
      <DialogFooter>
        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            testID={`${props.testID}-no`}
            variant="outline"
            disabled={saving()}
            ref={(node) => {
              noButton = node;
            }}
            onPress={no}
          >
            {props.no}
          </Button>
          <Button testID={`${props.testID}-yes`} loading={saving()} disabled={saving()} onPress={() => void yes()}>
            {t("abilities.alone.turnOn")}
          </Button>
        </View>
      </DialogFooter>
    </Dialog>
  );
}

/** Settings › What Bots can do: on asks first, off is one step. */
export function RunWithoutAskingRow() {
  const asking = signal(false);
  const saving = signal(false);
  const error = signal<string | null>(null);
  let control: ViewRef | undefined;
  const turnOff = async () => {
    saving.set(true);
    error.set(await save(false));
    saving.set(false);
  };
  return (
    <>
      <Row testID="abilities-alone-row" label={t("abilities.alone.label")}>
        <Switch
          testID="abilities-alone-switch"
          ref={(node) => {
            control = node;
          }}
          checked={runWithoutAsking() === "on"}
          disabled={saving() || !hostReady()}
          accessibilityLabel={t("abilities.alone.label")}
          onChange={(on) => {
            error.set(null);
            if (on) asking.set(true);
            else void turnOff();
          }}
        />
      </Row>
      <If when={error()}>
        {(message) => (
          <View testID="abilities-alone-error" role="alert" class="pb-2">
            <Text class="text-xs text-destructive">{message()}</Text>
          </View>
        )}
      </If>
      <ConsentDialog
        testID="abilities-alone-dialog"
        open={asking()}
        no={t("common.cancel")}
        onNo={() => asking.set(false)}
        onYes={() => asking.set(false)}
        onReturnFocus={() => control?.focus()}
      />
    </>
  );
}

/**
 * The one question at start, for an owner who has not answered yet. It waits for the plain Bots window: never over the
 * Host state screen, onboarding, a quit or a running update. A new owner has just made the first choices of the app, so
 * the question comes with the next start; until then a Bot that needs the yes says so in its conversation.
 */
export function RunWithoutAskingQuestion(props: { shellShown: boolean }) {
  const onboarded = signal(false);
  const answered = signal(false);
  effect(() => {
    if (showOnboarding()) onboarded.set(true);
  });
  // A Host that starts again after a restore has no answer.
  effect(() => {
    if (!hostReady()) answered.set(false);
  });
  const updating = () => {
    const step = updateView().running;
    return step === "install" || step === "restart";
  };
  const open = () =>
    runWithoutAsking() === "unasked"
    && props.shellShown && route().mode === "bots"
    && !onboarded() && !answered() && !isQuitting() && !updating();
  return (
    <ConsentDialog
      testID="start-alone-dialog"
      open={open()}
      no={t("abilities.alone.notNow")}
      onNo={() => {
        // Off holds without a saved no, so a failed save only means that the next start asks again.
        answered.set(true);
        void save(false);
      }}
      onYes={() => answered.set(true)}
    />
  );
}
