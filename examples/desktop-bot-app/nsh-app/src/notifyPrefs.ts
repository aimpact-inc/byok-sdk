import { signal, Storage } from "nsh";

/** Where phone push can go (#3062, #3223): Feishu robot (`lark-cli`), DingTalk enterprise robot (when brand-configured), WeCom intelligent robot, or WeChat (trial, ADR-0069 D7). */
export const PHONE_CHANNELS = ["feishu", "dingtalk", "wecom", "wechat"] as const;
export type PhoneChannel = (typeof PHONE_CHANNELS)[number];

/**
 * When and how the app may show a system notification (DESIGN.md §32, ADR-0069): on by default, with the system's sound
 * unless `sound` is off; `insist` also keeps the Dock icon (Windows: the taskbar button) asking until the owner comes
 * back. Quiet hours, when set, hold every notification from `quietFrom` to `quietTo` (local hours, 0–23; the span may
 * cross midnight). `phone` also sends each one, as one line, to Feishu (`feishu.sendToSelf`), DingTalk enterprise robot
 * (`dingtalkRobot.sendToSelf`), WeCom intelligent robot (`wecomRobot.sendToSelf`), or WeChat (`wechat.sendToSelf`); `phone.done` adds a line when a thread finishes. Kept on the device.
 */
export interface NotifyPrefs {
  readonly enabled: boolean;
  /** Also one notification for each thread that finishes; off to start. */
  readonly done: boolean;
  readonly sound: boolean;
  readonly insist: boolean;
  readonly quiet: { readonly from: number; readonly to: number } | null;
  readonly phone: PhonePush;
}

/** Phone push (#3062): on or off, where it goes (null until a connected service is picked), and whether finished threads go too. */
export interface PhonePush {
  readonly on: boolean;
  readonly channel: PhoneChannel | null;
  readonly done: boolean;
}

const STORAGE_KEY = "notify-prefs";
export const DEFAULT_QUIET = { from: 22, to: 8 } as const;
const prefsSignal = signal<NotifyPrefs>({
  enabled: true, done: false, sound: true, insist: false, quiet: null, phone: { on: false, channel: null, done: false },
});

export const notifyPrefs = (): NotifyPrefs => prefsSignal();

export function saveNotifyPrefs(next: NotifyPrefs): void {
  prefsSignal.set(next);
  void Storage.setItem(STORAGE_KEY, JSON.stringify(next)).catch(() => undefined);
}

const hour = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 24;

/** Reads the kept choice once at start; an unreadable entry keeps the defaults. */
export async function loadNotifyPrefs(): Promise<void> {
  const saved = await Storage.getItem(STORAGE_KEY);
  if (saved === null) return;
  try {
    const parsed = JSON.parse(saved) as {
      enabled?: unknown; done?: unknown; sound?: unknown; insist?: unknown; quiet?: { from?: unknown; to?: unknown } | null;
      phone?: { on?: unknown; channel?: unknown; done?: unknown };
    };
    const channel = parsed.phone?.channel;
    prefsSignal.set({
      enabled: parsed.enabled !== false,
      done: parsed.done === true,
      sound: parsed.sound !== false,
      insist: parsed.insist === true,
      quiet: parsed.quiet && hour(parsed.quiet.from) && hour(parsed.quiet.to) ? { from: parsed.quiet.from, to: parsed.quiet.to } : null,
      phone: {
        on: parsed.phone?.on === true,
        channel: (PHONE_CHANNELS as readonly unknown[]).includes(channel) ? channel as PhoneChannel : null,
        done: parsed.phone?.done === true,
      },
    });
  } catch {
    // An unreadable entry: the defaults stand.
  }
}

/** Whether `at` falls in the quiet hours (from inclusive, to exclusive; equal hours mean all day). */
export function inQuietHours(prefs: Pick<NotifyPrefs, "quiet">, at: Date): boolean {
  if (prefs.quiet === null) return false;
  const { from, to } = prefs.quiet;
  const now = at.getHours();
  if (from === to) return true;
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** The system notification for one ask: who and which thread, the kind of ask, and the sound the owner chose (ADR-0069). */
export function noticeOptions(
  notice: { readonly key: string; readonly title: string; readonly body: string },
  prefs: NotifyPrefs,
): { id: string; title: string; body: string; silent: boolean } {
  return { id: notice.key, title: notice.title, body: notice.body, silent: !prefs.sound };
}

/** Local hours of the digest: one notification counting the asks that were not urgent (ADR-0069 D6). */
export const DIGEST_HOURS = [9, 18] as const;

/** The next digest time after `now`. */
export function nextDigestAt(now: Date): Date {
  for (const hour of DIGEST_HOURS) {
    const at = new Date(now);
    at.setHours(hour, 0, 0, 0);
    if (at > now) return at;
  }
  const at = new Date(now);
  at.setDate(at.getDate() + 1);
  at.setHours(DIGEST_HOURS[0], 0, 0, 0);
  return at;
}
