import { t } from "../../i18n.ts";
import { errorText } from "../../statusCopy.ts";
import { signal, Text, untracked, View } from "nsh";
import type { HostSettings, NextPromptSetting as Setting } from "../../../../src/host/settings/types.ts";
import { toBridgeCallError } from "../../bridge.ts";
import { Row } from "./SettingsLayout.tsx";
import { Switch } from "../../ui/index.ts";

/**
 * Settings › General's next-message switch (owner 2026-12-18): on, each Bot ends a reply with the owner's likely next
 * message when one is obvious, and the composer offers it in grey. Saved the moment it changes; the Host applies it from
 * the next Turn on. A failed save puts the switch back and says why.
 */
export function NextPromptSetting(props: {
  saved: () => Setting;
  save: (setting: Setting) => Promise<HostSettings>;
  onSaved: (setting: Setting) => void;
}) {
  const enabled = signal(untracked(props.saved).enabled);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const toggle = async (next: boolean) => {
    if (busy()) return;
    enabled.set(next);
    busy.set(true);
    failure.set(null);
    try {
      props.onSaved((await props.save({ enabled: next })).nextPrompt);
    } catch (error) {
      enabled.set(!next);
      failure.set(toBridgeCallError(error).code);
    } finally {
      busy.set(false);
    }
  };
  return (
    <View>
      <Row label={t("settings.nextPrompt")}>
        <Switch
          testID="settings-next-prompt-switch"
          accessibilityLabel={t("settings.nextPrompt")}
          checked={enabled()}
          disabled={busy()}
          onChange={(checked) => void toggle(checked)}
        />
      </Row>
      <If when={failure()}>
        {(code) => (
          <View testID="settings-next-prompt-error" role="alert" class="px-4 pb-2">
            <Text class="text-xs text-destructive">{t("settings.nextPromptError", { error: errorText(code()) })}</Text>
          </View>
        )}
      </If>
    </View>
  );
}
