import { t } from "../../i18n.ts";
import { signal, Text, View } from "nsh";
import { closeChannelSheet, channelSheet, saveChannel, type ChannelSheet } from "../../store.ts";
import { CHANNEL_ANNOUNCEMENT_MAX, CHANNEL_NAME_MAX } from "../../../../src/bridge/domains/channel.ts";
import { createCommand } from "../conversation/command.ts";
import { Button, Dialog, DialogFooter, DialogHeader, DialogTitle, Field, FieldDescription, FieldLabel, Input, Textarea } from "../../ui/index.ts";

/**
 * The New Channel and Edit Channel dialog (ADR-0080), keyed by its sheet: each opening starts from the sheet's draft. A channel
 * has a name and an announcement only: it has no members, any Bot can be called into a topic.
 */
export function ChannelDialog() {
  const entries = () => {
    const entry = channelSheet();
    return entry === null ? [] : [entry];
  };
  return (
    <Each of={entries()} key={(entry) => entry.channel.id}>
      {(entry) => <ChannelForm entry={entry()} />}
    </Each>
  );
}

function ChannelForm(props: { entry: ChannelSheet }) {
  const name = signal(props.entry.channel.name);
  const announcement = signal(props.entry.channel.announcement);
  const command = createCommand();
  const invalid = () => (name().trim() === "" ? t("channels.form.nameRequired") : null);
  const save = async () => {
    if (invalid() !== null || command.busy()) return;
    const saved = await command.run(() =>
      saveChannel({ id: props.entry.channel.id, name: name().trim(), announcement: announcement().trim() }),
    );
    if (saved) closeChannelSheet(props.entry, true);
  };
  return (
    <Dialog
      testID="channel-dialog"
      open
      onOpenChange={(open) => {
        if (!open && !command.busy()) closeChannelSheet(props.entry, false);
      }}
    >
      <DialogHeader>
        <DialogTitle>{props.entry.creating ? t("channels.new") : t("channels.edit")}</DialogTitle>
      </DialogHeader>
      <Field>
        <FieldLabel required>{t("channels.form.name")}</FieldLabel>
        <Input testID="channel-dialog-name" value={name()} maxLength={CHANNEL_NAME_MAX} accessibilityLabel={t("channels.form.name")} onChange={(e) => name.set(e.value)} />
      </Field>
      <Field>
        <FieldLabel>{t("channels.form.announcement")}</FieldLabel>
        <Textarea
          testID="channel-dialog-announcement"
          value={announcement()}
          maxLength={CHANNEL_ANNOUNCEMENT_MAX}
          accessibilityLabel={t("channels.form.announcement")}
          onChange={(e) => announcement.set(e.value)}
        />
        <FieldDescription>{t("channels.form.announcementHint")}</FieldDescription>
      </Field>
      <If when={invalid()}>
        {(message) => <Text testID="channel-dialog-invalid" class="text-xs text-muted-foreground">{message()}</Text>}
      </If>
      <If when={command.error()}>
        <View role="alert" testID="channel-dialog-error">
          <Text class="text-xs text-destructive">{command.error()}</Text>
        </View>
      </If>
      <DialogFooter>
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <Button testID="channel-dialog-cancel" variant="outline" disabled={command.busy()} onPress={() => closeChannelSheet(props.entry, false)}>
            {t("common.cancel")}
          </Button>
          <Button testID="channel-dialog-save" loading={command.busy()} disabled={invalid() !== null || command.busy()} onPress={() => void save()}>
            {t("common.save")}
          </Button>
        </View>
      </DialogFooter>
    </Dialog>
  );
}
