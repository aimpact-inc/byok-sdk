import { t } from "../../i18n.ts";
import { cleanup, Text, View, type ViewRef } from "nsh";
import { Button, Dialog, DialogFooter, DialogHeader, DialogTitle } from "../../ui/index.ts";

export interface ArchiveBotDialogProps {
  /** Test ids are `<idPrefix>-dialog`, `-keep`, `-confirm` and `-error`. */
  idPrefix: string;
  open: boolean;
  busy: boolean;
  error: string | null;
  onKeep: () => void;
  onConfirm: () => void;
  /** Where focus goes when the dialog closes: the control that opened it. */
  returnFocus: () => ViewRef | undefined;
}

/**
 * The one Archive Bot confirmation. Archive is irreversible (the Host never takes an archived Bot back), so it always asks
 * once more and opens on Keep Bot. The header's More menu and the Bot sheet's footer each mount it with their own
 * state and focus return.
 */
export function ArchiveBotDialog(props: ArchiveBotDialogProps) {
  let keepButton: ViewRef | undefined;
  cleanup(() => {
    keepButton = undefined;
  });
  return (
    <Dialog
      testID={`${props.idPrefix}-dialog`}
      role="alertdialog"
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onKeep();
      }}
      initialFocusRef={() => keepButton}
      onReturnFocus={() => props.returnFocus()?.focus()}
    >
      <DialogHeader>
        <DialogTitle>{t("profile.archive")}</DialogTitle>
      </DialogHeader>
      <If when={props.error}>
        <View role="alert" testID={`${props.idPrefix}-error`}>
          <Text class="text-xs text-destructive">{props.error}</Text>
        </View>
      </If>
      <DialogFooter>
        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            testID={`${props.idPrefix}-keep`}
            variant="outline"
            disabled={props.busy}
            ref={(node) => {
              keepButton = node;
            }}
            onPress={() => props.onKeep()}
          >
            {t("profile.keep")}
          </Button>
          <Button
            testID={`${props.idPrefix}-confirm`}
            variant="destructive"
            loading={props.busy}
            disabled={props.busy}
            onPress={() => props.onConfirm()}
          >
            {t("profile.archivePermanently")}
          </Button>
        </View>
      </DialogFooter>
    </Dialog>
  );
}
