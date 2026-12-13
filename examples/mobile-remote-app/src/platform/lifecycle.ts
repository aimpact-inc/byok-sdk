import { cleanup, effect, lifecycle, network, platform, Storage, wakeCount } from "nsh";

export type AppLifecycleState = "active" | "inactive" | "background";

export interface PlatformLifecycleObserver {
  onBackground(): void;
  onResume(): void;
  onOnlineRestored?: () => void;
}

/**
 * Watches NSH `lifecycle()`, `wakeCount()`, and `network()` transitions.
 * Fires `onBackground` when leaving foreground and `onResume` when returning to `active`
 * from `background` (or after a system sleep wake).
 */
export function observePlatformLifecycle(observer: PlatformLifecycleObserver): void {
  let prevState: AppLifecycleState = lifecycle() as AppLifecycleState;
  let wasBackground = prevState === "background";
  let prevWake = wakeCount();
  let wasOffline = !network().online;

  effect(() => {
    const nextState = lifecycle() as AppLifecycleState;
    if (nextState === "background" && prevState !== "background") {
      wasBackground = true;
      prevState = nextState;
      observer.onBackground();
      return;
    }
    if (nextState === "active" && wasBackground) {
      wasBackground = false;
      prevState = nextState;
      observer.onResume();
      return;
    }
    prevState = nextState;
  });

  effect(() => {
    const wakes = wakeCount();
    if (wakes > prevWake) {
      prevWake = wakes;
      observer.onResume();
    }
  });

  effect(() => {
    const online = network().online;
    if (online && wasOffline) {
      wasOffline = false;
      observer.onOnlineRestored?.();
    } else if (!online) {
      wasOffline = true;
    }
  });

  cleanup(() => {
    wasBackground = false;
  });
}

export function defaultPhoneDeviceLabel(): string {
  switch (platform.os) {
    case "ios":
      return "iPhone";
    case "android":
      return "Android";
    default:
      return "Mobile Remote";
  }
}

const SELECTED_TAB_KEY = "mobile.selectedTab";

export async function readSavedTab<T extends string>(allowed: readonly T[], fallback: T): Promise<T> {
  try {
    const raw = await Storage.getItem(SELECTED_TAB_KEY);
    if (typeof raw === "string" && (allowed as readonly string[]).includes(raw)) {
      return raw as T;
    }
  } catch {
    // Ignore storage read issues and fall back cleanly.
  }
  return fallback;
}

export function writeSavedTab(tab: string): void {
  void Storage.setItem(SELECTED_TAB_KEY, tab).catch(() => {});
}
