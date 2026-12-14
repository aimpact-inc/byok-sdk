import { View } from "nsh";
import { encodeQr } from "./qr.ts";
import { cn } from "nsh-design";

export interface QrCodeProps {
  /** What a phone's camera reads: a link or pairing URI, at most 666 UTF-8 bytes. Longer text draws nothing. */
  text: string;
  /** What the code holds, for screen readers ("Sign-in link as a QR code"); the page shows the text itself too. */
  accessibilityLabel: string;
  /** Points per module (default 4). */
  moduleSize?: number;
  testID?: string;
  class?: string;
}

/**
 * A QR code (kit extension, no shadcn/ui counterpart): black modules on white with the four-module quiet zone, in both
 * themes, since cameras expect dark on light. Each row is drawn as runs, so a 33-module code is a few hundred views.
 */
export function QrCode(props: QrCodeProps) {
  const size = () => props.moduleSize ?? 4;
  const rows = () =>
    (encodeQr(props.text) ?? []).map((row) => {
      const runs: { dark: boolean; length: number }[] = [];
      for (const dark of row) {
        const last = runs.at(-1);
        if (last?.dark === dark) last.length++;
        else runs.push({ dark, length: 1 });
      }
      return runs;
    });
  return (
    <If when={rows().length > 0}>
      <View
        testID={props.testID}
        accessible
        role="image"
        accessibilityLabel={props.accessibilityLabel}
        class={cn("self-start rounded-md bg-white", props.class)}
        style={{ padding: size() * 4 }}
      >
        <Each of={rows()} key="index">
          {(runs) => (
            <View class="flex-row" style={{ height: size() }}>
              <Each of={runs()} key="index">
                {(run) => <View class={run().dark ? "bg-black" : ""} style={{ width: run().length * size(), height: size() }} />}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
