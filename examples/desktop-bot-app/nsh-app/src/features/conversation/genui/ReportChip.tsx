import { t, tCount } from "../../../i18n.ts";
import { driveSavedFor, selectedBotId } from "../../../store.ts";
import { AnswerChip } from "./AnswerChip.tsx";
import { reportCard } from "./reports.ts";
import type { ReportShape } from "./surface.ts";
import type { RestoreFocus } from "./WidgetCard.tsx";

/** Opens the report's full view, with the way to give the focus back to its chip. */
export type OpenReport = (restoreFocus: RestoreFocus) => void;

/**
 * What a report's chip says under its title, in one line (ADR-0090): its kind, how many blocks it holds, its Data as
 * of, and that some did not load or that it sits in Google Drive. A report the Host cannot restore says so instead.
 */
export function reportFacts(item: ReportShape, inDrive: boolean): string {
  const model = reportCard(item);
  if (model.state === "unavailable") return t("report.unavailable.body");
  const envelope = item.envelope!;
  const notLoaded = envelope.blockCount - envelope.readyBlockCount;
  return [
    t(`report.layout.${item.layout}`),
    ...item.subjects,
    tCount("report.count.blocks", envelope.blockCount),
    ...(notLoaded > 0 ? [tCount("report.count.notLoaded", notLoaded)] : []),
    ...(model.asOf === "" ? [] : [model.asOf]),
    ...(inDrive ? [t("drive.inDrive")] : []),
  ].join(" · ");
}

/**
 * A report in the conversation (ADR-0090, DESIGN.md §22): one chip under the Bot's reply, the cards it cites folded
 * into it. Its title is the report's conclusion; a press opens the report in the right panel.
 */
export function ReportChip(props: { item: ReportShape; onOpen: OpenReport }) {
  const model = () => reportCard(props.item);
  const inDrive = () => {
    const botId = selectedBotId();
    return botId !== null && driveSavedFor(botId, props.item.key) !== undefined;
  };
  return (
    <AnswerChip
      testID={`report-${props.item.key}`}
      icon="file-text"
      title={model().title}
      facts={reportFacts(props.item, inDrive())}
      accessibilityLabel={t("report.openNamed", { title: model().title })}
      disabled={model().state === "unavailable"}
      onOpen={props.onOpen}
    />
  );
}
