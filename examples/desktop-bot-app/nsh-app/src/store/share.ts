import { signal } from "nsh";
import { bridge } from "../bridge.ts";

/** Where a report can be shared, as the Host's `thread.shareOffer` answers it (ADR-0090 D7). */
export interface ShareOffer {
  readonly destination: string | null;
  readonly targets: readonly ShareTarget[];
}
export type ShareTarget = "link" | "phone";

const NONE: ShareOffer = { destination: null, targets: [] };
const offerSignal = signal<ShareOffer>(NONE);
let asked = false;

/**
 * The fork's share offer, read once per run on the first report menu that needs it: the public desktop offers none, so
 * its ↗ menu holds 在浏览器里看 alone. A failed read offers none too.
 */
export function shareOffer(): ShareOffer {
  if (!asked) {
    asked = true;
    void bridge.call("thread.shareOffer", undefined).then(
      (offer) => offerSignal.set(offer?.destination ? { destination: offer.destination, targets: offer.targets } : NONE),
      () => offerSignal.set(NONE),
    );
  }
  return offerSignal();
}

/** Sends one report's read-only page to the fork's share extension, after the owner confirmed it: where it opens. */
export function shareReport(params: {
  botId: string;
  itemKey: string;
  rev: number;
  target: ShareTarget;
  title: string;
  html: string;
}): Promise<{ url: string }> {
  return bridge.call("thread.share", params);
}

/** UTF-8 bytes of `text`, the size a share discloses (NSH's QuickJS has no `TextEncoder`). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}
