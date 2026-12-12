import { cleanup, effect, untracked, type ViewRef } from "nsh";
import { t } from "../../../i18n.ts";
import { Button, Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../ui/index.ts";
import type { WidgetShape } from "./surface.ts";

/** One submission of a widget's action: what `thread.act` sends, at the rev the reader saw. */
export interface ActionSubmission {
  readonly botId: string;
  readonly itemKey: string;
  readonly rev: number;
  /** The A2UI action event `name`: the widget's action id. */
  readonly action: string;
  /** The event context: form field id to chosen value, or `{ choice }`. */
  readonly values: Readonly<Record<string, unknown>>;
}

/** A submission that waits for the reader's confirmation; the owner keeps one at a time. */
export type ConfirmationRequest = ActionSubmission;

type ActionFacts = WidgetShape["actions"][string];

/** A destructive action, or one the Bot gave a confirmation, asks before it is sent (ADR-053 D4, D7.5). */
export const needsConfirmation = (facts: ActionFacts | undefined): boolean =>
  facts !== undefined && (facts.destructive === true || facts.confirm !== undefined);

/** The text of the confirmation. The spec's own text is optional, and can be empty. */
export function confirmationText(facts: ActionFacts) {
  return {
    title: facts.confirm?.title || t("widget.confirm.title"),
    body: facts.confirm?.body || t("widget.confirm.body", { action: facts.label }),
    confirmLabel: facts.confirm?.confirmLabel || facts.label,
    cancelLabel: facts.confirm?.cancelLabel || t("common.cancel"),
  };
}

/** True while `request` still is a submission the reader can confirm: its widget at the same rev, the action not yet accepted. */
export const isPending = (item: WidgetShape, request: ConfirmationRequest): boolean =>
  request.itemKey === item.key &&
  request.rev === item.rev &&
  needsConfirmation(item.actions[request.action]) &&
  !(item.acceptedActions ?? []).includes(request.action);

export interface WidgetConfirmationProps {
  item: WidgetShape;
  request: ConfirmationRequest;
  /** Runs on every way out, before `onSubmit` when the reader confirms, and once `request` is no longer pending. */
  onClose: () => void;
  onSubmit: (submission: ActionSubmission) => void;
}

/**
 * The confirmation of one widget's action, from the app's action table. The owner mounts it outside the List, only
 * while it holds a request of one of its widgets.
 */
export function WidgetConfirmation(props: WidgetConfirmationProps) {
  let cancelButton: ViewRef | undefined;
  cleanup(() => {
    cancelButton = undefined;
  });
  const pending = () => isPending(props.item, props.request);
  // A new rev or an acceptance makes the request stale: the dialog closes and does not open again.
  effect(() => {
    if (!pending()) untracked(() => props.onClose());
  });
  const facts = () => props.item.actions[props.request.action];
  const text = () => {
    const current = facts();
    return current === undefined ? null : confirmationText(current);
  };
  const confirm = () => {
    if (!pending()) return;
    const request = props.request;
    props.onClose();
    props.onSubmit(request);
  };
  return (
    <If when={text()}>
      {(shown) => (
        <Dialog
          testID="widget-confirmation"
          role="alertdialog"
          open={pending()}
          onOpenChange={(open) => {
            if (!open) props.onClose();
          }}
          initialFocusRef={() => cancelButton}
        >
          <DialogHeader>
            <DialogTitle>{shown().title}</DialogTitle>
            <DialogDescription>{shown().body}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              testID="widget-confirmation-cancel"
              variant="outline"
              ref={(node) => {
                cancelButton = node;
              }}
              onPress={props.onClose}
            >
              {shown().cancelLabel}
            </Button>
            <Button testID="widget-confirmation-submit" variant={facts()?.destructive === true ? "destructive" : "default"} onPress={confirm}>
              {shown().confirmLabel}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </If>
  );
}
