import { Text, View } from "nsh";
import type { SkillsLibraryView } from "../../../../src/bridge/domains/settings.ts";
import { t } from "../../i18n.ts";
import { SheetSection } from "./SheetSection.tsx";
import { Button, Card, Checkbox, Spinner } from "../../ui/index.ts";

/** The Skills section of the Bot sheet's Tools tab: the library's skills as checkboxes. */
export function BotSkillsPicker(props: {
  library: SkillsLibraryView | undefined;
  selected: readonly string[];
  /** Whether the Bot's agent takes skills; without it the skills show disabled under a notice. */
  supported: boolean;
  error: string | null;
  loading: boolean;
  disabled: boolean;
  onToggle: (id: string, checked: boolean) => void;
  onRetry: () => void;
  onLibrary: () => void;
}) {
  // A plugin's skills go on and off with the plugin (`BotPluginsPanel.tsx`).
  const skills = () => (props.library?.skills ?? []).filter((skill) => skill.plugin === undefined);
  return (
    <SheetSection
      testID="conv-profile-skills"
      title={t("profile.skills")}
      action={
        <Button size="sm" variant="link" testID="conv-skills-library" onPress={props.onLibrary} disabled={props.disabled}>
          {t("profile.skillLibrary")}
        </Button>
      }
    >
      <View class="gap-1.5">
        <If when={props.loading}><Spinner label={t("profile.skillsLoading")} /></If>
        <If when={props.error}>
          {(error) => (
            <View role="alert" class="flex-row items-center gap-3">
              <Text class="text-xs flex-1 text-destructive">{error()}</Text>
              <Button size="sm" variant="outline" testID="conv-skills-retry" onPress={props.onRetry} disabled={props.disabled || props.loading}>
                {t("common.retry")}
              </Button>
            </View>
          )}
        </If>
        <If when={props.library !== undefined && skills().length === 0 && !props.loading}>
          <Text class="px-1 text-sm text-muted-foreground">{t("profile.skillsEmpty")}</Text>
        </If>
        <If when={skills().length > 0}>
          <Card size="xs">
            <Each of={skills()} key={(skill) => skill.id}>
              {(skill) => {
                const selected = () => props.selected.includes(skill().id);
                const broken = () => {
                  const entry = skill();
                  return entry.status === "verified" ? null : entry;
                };
                // A skill that did not verify can still be cleared: while it stays selected, the Host refuses every save.
                const locked = () => broken() !== null && !selected();
                return (
                  <View class="min-h-11 px-3 py-1.5 justify-center gap-1">
                    <Checkbox
                      testID={`conv-skill-${skill().id}`}
                      label={skill().id}
                      checked={selected()}
                      disabled={!props.supported || props.disabled || props.loading || locked()}
                      onChange={(checked) => props.onToggle(skill().id, checked)}
                    />
                    <If when={selected() ? broken() : null}>
                      {(entry) => (
                        <View testID={`conv-skill-${skill().id}-broken`} role="alert">
                          <Text class="text-xs pl-6 text-destructive">{t("profile.skillBroken", { code: entry().code })}</Text>
                        </View>
                      )}
                    </If>
                  </View>
                );
              }}
            </Each>
          </Card>
        </If>
        <If when={!props.supported}>
          <Card size="xs" variant="warning" testID="conv-profile-skills-unsupported">
            <Text class="text-xs text-foreground">{t("profile.skillsUnsupported")}</Text>
          </Card>
        </If>
      </View>
    </SheetSection>
  );
}
