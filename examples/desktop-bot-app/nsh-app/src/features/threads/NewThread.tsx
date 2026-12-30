import { cleanup, keymap, signal, Text, View, type InputRef } from "nsh";
import { t } from "../../i18n.ts";
import { closeNewThread, hostReady, newThreadOpen, openNewThread } from "../../store.ts";
import { createCommand } from "../conversation/command.ts";
import { threadErrorText } from "./copy.ts";
import { Button, Dialog, DialogFooter, DialogHeader, DialogTitle, Field, FieldLabel, Input } from "../../ui/index.ts";

/** The Host's limit of a thread title, in code points (ADR-057, `THREAD_TITLE_MAX_LENGTH`). */
const TITLE_MAX = 80;

/**
 * New thread (DESIGN.md §23): the owner names a thread of the Bot, which the Host opens with no Turn (`thread.open`), and the
 * centre shows it, ready for the first message. A refusal (the Bot's open-thread limit, a title the Host refuses) shows here.
 * New Thread… (`mod+t`, DESIGN.md §25) and the conversation header's New thread open it with the focus in its title;
 * the right panel's Threads tab only shows status. Return creates the thread, as Create does, wherever the focus is in
 * the dialog: the title field submits itself, a focused button keeps its own Return, and anywhere else (the focus left
 * the field, or never reached it) the dialog's default action takes it.
 */
export function NewThreadDialog(props: { botId: string }) {
  return (
    <If when={newThreadOpen()}>
      <NewThreadForm botId={props.botId} />
    </If>
  );
}

/** The dialog while it shows: a fresh title and no error each time it opens. */
function NewThreadForm(props: { botId: string }) {
  let field: InputRef | undefined;
  cleanup(() => {
    field = undefined;
  });
  const title = signal("");
  const command = createCommand(threadErrorText);
  const trimmed = () => title().trim();
  const close = () => {
    if (!command.busy()) closeNewThread();
  };
  const create = async () => {
    if (trimmed() === "" || command.busy() || !hostReady()) return;
    if (await command.run(() => openNewThread(props.botId, trimmed()))) closeNewThread();
  };
  // Default `when`: never while a text field has the focus (its own `onSubmit` runs), and a focused control's Return
  // presses that control first.
  keymap.bind("enter", () => void create());
  return (
    <Dialog
      testID="thread-new"
      open
      closeOnBackdropPress={false}
      initialFocusRef={() => field}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("threads.new")}</DialogTitle>
      </DialogHeader>
      <Field>
        <FieldLabel>{t("threads.newTitle")}</FieldLabel>
        <Input
          testID="thread-new-title"
          ref={(node) => {
            field = node;
          }}
          maxLength={TITLE_MAX}
          placeholder={t("threads.newPlaceholder")}
          accessibilityLabel={t("threads.newTitle")}
          value={title()}
          disabled={command.busy()}
          onChange={(e) => title.set(e.value)}
          onSubmit={() => void create()}
        />
      </Field>
      <If when={command.error()}>
        {(message) => (
          <View testID="thread-new-error" role="alert">
            <Text class="text-sm text-destructive">{message()}</Text>
          </View>
        )}
      </If>
      <DialogFooter>
        <View class="flex-row items-center justify-end gap-2">
          <Button testID="thread-new-cancel" variant="outline" disabled={command.busy()} onPress={close}>
            {t("common.cancel")}
          </Button>
          <Button
            testID="thread-new-create"
            loading={command.busy()}
            disabled={trimmed() === "" || !hostReady()}
            onPress={() => void create()}
          >
            {t("threads.create")}
          </Button>
        </View>
      </DialogFooter>
    </Dialog>
  );
}
