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
const epochSignal = signal(0);
let state: "idle" | "loading" | "loaded" | "failed" = "idle";
let generation = 0;

function fetchOffer(): void {
  if (state !== "idle") return;
  const gen = ++generation;
  state = "loading";
  void bridge.call("thread.shareOffer", undefined).then(
    (offer) => {
      if (gen !== generation) return;
      state = "loaded";
      offerSignal.set(offer?.destination ? { destination: offer.destination, targets: offer.targets } : NONE);
    },
    () => {
      if (gen !== generation) return;
      state = "failed";
      offerSignal.set(NONE);
    },
  );
}

/**
 * The fork's share offer, read once per successful Host connection on the first report menu that needs it: the public
 * desktop offers none, so its ↗ menu holds 在浏览器里看 alone. A transient failure resets on reconnect or the next menu.
 */
export function shareOffer(): ShareOffer {
  epochSignal();
  if (state === "idle") fetchOffer();
  return offerSignal();
}

/** Retries a previously failed `thread.shareOffer` read without repeating a successful or in-flight read. */
export function retryShareOffer(): void {
  if (state !== "failed") return;
  state = "idle";
  fetchOffer();
}

/** Clears cached share offer state when the Host starts or reconnects so mounted menus re-query `thread.shareOffer`. */
export function resetShareOffer(): void {
  generation += 1;
  state = "idle";
  epochSignal.update((n) => n + 1);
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
