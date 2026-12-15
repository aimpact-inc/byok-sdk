import { UrlScheme } from "nsh";

const PAIRING_URI_PREFIX = "byok-remote://v1/pair?";

/** Platform boundary for QR pairing payloads (OS camera deep link or injected scanner). */
export interface MobileQrScanner {
  /** Whether an interactive in-app camera scanner is available on this runtime. */
  readonly interactiveAvailable: boolean;
  /** Opens the platform QR scanner if available, resolving to raw QR text or `null` on cancel. */
  scan(): Promise<string | null>;
  /** Subscribes to inbound `byok-remote://v1/pair?...` URIs from the OS camera / system link handoff. */
  onPairingUri(listener: (uri: string) => void): () => void;
}

// `UrlScheme.url()` keeps returning the last link after it was delivered, so each mount of the pair
// screen would hand it over again; a link the user already saw (and maybe cancelled) is not re-sent.
let lastDeliveredUri: string | null = null;

function isPairingUri(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PAIRING_URI_PREFIX);
}

/**
 * Default NSH 0.9 platform QR bridge: listens for `byok-remote://v1/pair?...` URLs handed off
 * by the iOS/Android system camera QR reader (via `nsh.json` `schemes: ["byok-remote"]`).
 */
export const defaultMobileQrScanner: MobileQrScanner = {
  interactiveAvailable: false,
  async scan(): Promise<string | null> {
    return null;
  },
  onPairingUri(listener: (uri: string) => void): () => void {
    const initial = UrlScheme.url();
    if (isPairingUri(initial) && initial !== lastDeliveredUri) {
      lastDeliveredUri = initial;
      queueMicrotask(() => listener(initial));
    }
    return UrlScheme.on("open", (event: unknown) => {
      const url = typeof event === "string" ? event : (event as { url?: unknown } | null)?.url;
      if (isPairingUri(url)) {
        lastDeliveredUri = url;
        listener(url);
      }
    });
  },
};
