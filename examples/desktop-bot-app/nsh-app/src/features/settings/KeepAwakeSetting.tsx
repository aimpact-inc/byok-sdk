import { resource, signal } from "nsh";
import { toBridgeCallError } from "../../bridge.ts";
import { t } from "../../i18n.ts";
import { readKeepAwake, saveKeepAwake } from "../../store.ts";
import { Switch } from "../../ui/index.ts";
import { ErrorText, Row } from "./SettingsLayout.tsx";

/**
 * Settings › General: the computer stays awake while a Bot has a task (on unless turned off). Off, it sleeps as it would
 * without the app, which saves a laptop's battery. The display can turn off either way.
 */
export function KeepAwakeSetting() {
  const stored = resource(() => 1, readKeepAwake);
  const saving = signal(false);
  const failure = signal<string | null>(null);
  const toggle = async (next: boolean) => {
    if (saving()) return;
    saving.set(true);
    failure.set(null);
    try {
      stored.mutate(await saveKeepAwake(next));
    } catch (error) {
      failure.set(toBridgeCallError(error).message);
    } finally {
      saving.set(false);
    }
  };
  return (
    <>
      <Row label={t("settings.keepAwake")}>
        <Switch
          testID="settings-keep-awake"
          accessibilityLabel={t("settings.keepAwake")}
          checked={stored() !== false}
          disabled={saving() || stored() === undefined}
          onChange={(on) => void toggle(on)}
        />
      </Row>
      <If when={failure()}>
        {(message) => <ErrorText testID="settings-keep-awake-error" class="pb-2" message={t("settings.keepAwakeError", { error: message() })} />}
      </If>
    </>
  );
}
