import { Text } from "nsh";
import { TextView } from "nsh/base";
import { openAllowedExternalUrl } from "../links.ts";
import { cn, READING } from "../ui/index.ts";
import { AiNarrative } from "./index.ts";

export interface MarkdownViewProps {
  markdown: string;
  /** The text is still arriving: syntax its end leaves open shows as if closed. */
  streaming?: boolean;
  selectable?: boolean;
  /** Model-written widget text (ADR-053 D8): HTML shows as text, an image as its alt text, and a link as its text. */
  inert?: boolean;
  /** Shows a static caret after the last block (a streaming reply's). */
  streamingCaret?: boolean;
  testID?: string;
  /**
   * Receives every pressed link, and whether Cmd (Ctrl elsewhere) was held: the conversation opens it in the right
   * panel's browser, or with the key held in the default browser (ADR-0073 D5). Defaults to the `links.ts` allowlist gate.
   */
  onLinkPress?: (url: string, elsewhere: boolean) => void;
  /** Text classes for every part, such as the narrative color of `AiNarrative`. */
  class?: string;
  /** Sets the text a step above body size with room between lines (DESIGN.md § Type): the Bot's own replies. */
  reading?: boolean;
}

/**
 * Markdown through `nsh/base` `TextView`. Links are always `"report"`, never `"open"` (ADR-052 D2): a press reaches
 * `onLinkPress` only, so the `links.ts` allowlist stays the single gate before `openUrl`. No prop changes that.
 */
export function MarkdownView(props: MarkdownViewProps) {
  return (
    <TextView
      testID={props.testID}
      markdown={props.markdown}
      options={{
        streaming: Boolean(props.streaming),
        ...(props.inert ? { html: false, images: false, links: false } : {}),
      }}
      selectable={Boolean(props.selectable)}
      links="report"
      streamingCaret={props.streamingCaret ? <Text class="text-muted-foreground">▍</Text> : undefined}
      onLinkPress={(event) => {
        if (props.onLinkPress) {
          props.onLinkPress(event.url, event.modifiers.platform || event.modifiers.control);
        } else {
          void openAllowedExternalUrl(event.url);
        }
      }}
      class={cn(props.reading && READING, props.class)}
    />
  );
}
