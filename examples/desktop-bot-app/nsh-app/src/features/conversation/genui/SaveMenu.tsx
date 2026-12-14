import { signal } from "nsh";
import type { DriveSaveTarget } from "../../../../../src/bridge/domains/drive.ts";
import type { CliConnectorId } from "../../../../../src/bridge/domains/cli-connectors.ts";
import type { ReportSurfaceRead } from "../../../../../src/host/genui/wire.ts";
import { reportMarkdown } from "../../../../../src/widgets/report-markdown.ts";
import { t } from "../../../i18n.ts";
import { openExternalUrlOnDomains } from "../../../links.ts";
import {
  cliConnectorConnected,
  cliSaved,
  driveConnected,
  driveSavedFor,
  notionConnected,
  notionSavedFor,
  onedriveConnected,
  onedriveSavedFor,
  saveToCliConnector,
  saveToDrive,
  saveToNotion,
  saveToOneDrive,
} from "../../../store.ts";
import { Button, DropdownMenu, DropdownMenuItem, Icon } from "../../../ui/index.ts";
import { ConnectorMark } from "../../settings/ConnectorMark.tsx";

export type SaveService = "google_drive" | "onedrive" | "notion" | CliConnectorId;

/** Where each service's saved copies open; a company account may sit under its own subdomain. */
const COPY_DOMAINS: Readonly<Record<SaveService, readonly string[]>> = {
  google_drive: ["drive.google.com", "docs.google.com"],
  onedrive: ["onedrive.live.com", "1drv.ms", "sharepoint.com"],
  notion: ["notion.so", "notion.site"],
  feishu: ["feishu.cn", "larksuite.com"],
  dingtalk: ["dingtalk.com"],
};

/** One service in the menu: whether it is connected, its copy of this report at this rev, and how to save there. */
interface SaveEntry {
  readonly service: SaveService;
  readonly connected: () => boolean;
  /** The copy at this rev or newer, with where it opens; null when there is none yet or it is older. */
  readonly current: () => { url: string | null } | null;
  readonly save: () => Promise<unknown>;
}

/**
 * 存到… (#3062, DESIGN.md §41): one icon button in a report's header that lists every connected service, each with its
 * mark and name. A service already holding this rev shows a check, and pressing it opens the copy there; otherwise a
 * press saves the report, into the same file, page or document when an older rev is there. The Report tab saves the
 * report (a PDF to Google Drive and OneDrive, a page to Notion, a document to 飞书 and 钉钉); the Data tab saves its tables
 * (a Google Sheet, a spreadsheet in OneDrive). Nothing shows while no service is connected.
 */
export function SaveMenu(props: {
  testID: string;
  botId: string;
  itemKey: string;
  read: ReportSurfaceRead;
  tab: "report" | "data";
  target: () => DriveSaveTarget;
  onFailed: (failure: { service: SaveService; reason: string } | null) => void;
}) {
  const saving = signal(false);
  const rev = () => props.read.rev;
  const kind = () => props.target().kind;
  const atRev = (copy: { rev: number; url: string | null } | undefined) => (copy !== undefined && copy.rev >= rev() ? { url: copy.url } : null);
  const report = () => ({ botId: props.botId, key: props.itemKey });
  const cliCopies = { feishu: cliSaved("feishu", report), dingtalk: cliSaved("dingtalk", report) };
  const cli = (id: CliConnectorId): SaveEntry => ({
    service: id,
    connected: () => cliConnectorConnected(id),
    current: () => atRev(cliCopies[id]() ?? undefined),
    save: () => saveToCliConnector(id, props.botId, props.itemKey, rev(), reportMarkdown({ spec: props.read.spec, surface: props.read.surface })),
  });
  const entries = (): readonly SaveEntry[] => [
    {
      service: "google_drive",
      connected: driveConnected,
      current: () => atRev(driveSavedFor(props.botId, props.itemKey, kind())),
      save: () => saveToDrive(props.botId, props.target()),
    },
    {
      service: "onedrive",
      connected: onedriveConnected,
      current: () => atRev(onedriveSavedFor(props.botId, props.itemKey, kind())),
      save: () => saveToOneDrive(props.botId, props.target()),
    },
    ...(props.tab === "report"
      ? [
        {
          service: "notion",
          connected: notionConnected,
          current: () => atRev(notionSavedFor(props.botId, props.itemKey)),
          save: () => saveToNotion(props.botId, props.itemKey),
        } satisfies SaveEntry,
        cli("feishu"),
        cli("dingtalk"),
      ]
      : []),
  ];
  const shown = () => entries().filter((entry) => entry.connected());
  const press = async (entry: SaveEntry) => {
    const copy = entry.current();
    if (copy?.url) return void openExternalUrlOnDomains(copy.url, COPY_DOMAINS[entry.service]);
    saving.set(true);
    props.onFailed(null);
    try {
      await entry.save();
    } catch (error) {
      props.onFailed({ service: entry.service, reason: error instanceof Error ? error.message : String(error) });
    } finally {
      saving.set(false);
    }
  };
  return (
    <If when={shown().length > 0}>
      <DropdownMenu
        testID={`${props.testID}-menu`}
        align="end"
        trigger={
          <Button testID={props.testID} variant="ghost" size="icon-sm" accessibilityLabel={t("save.to")} loading={saving()}>
            <Icon name="cloud-upload" />
          </Button>
        }
      >
        <Each of={shown()} key={(entry) => entry.service}>
          {(entry) => (
            <DropdownMenuItem
              testID={`${props.testID}-${entry().service}${entry().current() === null ? "" : "-open"}`}
              leading={<ConnectorMark connector={entry().service} size="xs" />}
              trailingIcon={entry().current() === null ? undefined : "check"}
              accessibilityLabel={t(entry().current() === null ? "save.toService" : "save.openIn", { service: t(`connectors.${entry().service}Title`) })}
              disabled={saving()}
              onSelect={() => void press(entry())}
            >
              {t(`connectors.${entry().service}Title`)}
            </DropdownMenuItem>
          )}
        </Each>
      </DropdownMenu>
    </If>
  );
}
