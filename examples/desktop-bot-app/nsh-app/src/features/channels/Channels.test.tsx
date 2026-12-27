import { describe, expect, open, test } from "nsh/test";
import type { ChannelSummary, ChannelView, TopicSummary, TopicView } from "../../../../src/host/channels/view.ts";
import { mainThread } from "../threads/testkit.ts";

type Call = { method: string; params: any };

const bot = (id: string, name: string) => ({
  id, name, role: "Helps", persona: "Short.", model: "claude", archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${id}`,
});
const BOTS = [bot("writer", "Writer"), bot("reader", "Reader")];
const CHANNEL: ChannelSummary = { id: "channel-1", name: "Desk", announcement: "Ship on Friday", topics: 2, at: Date.now(), unread: true };
const topic = (id: string, overrides: Partial<TopicSummary> = {}): TopicSummary => ({
  id, title: `Topic ${id}`, tags: [], pinned: false, archived: false, created: Date.now() - 120_000, at: Date.now() - 60_000,
  latest: { from: "writer", text: "Markets were calm. More below." }, bots: ["writer"], status: "ready_for_review", budget: null, replies: 1,
  unread: false, toMain: true, ...overrides,
});
const TOPICS = [
  topic("t-need", { title: "Pick a chart", status: "needs_you", tags: ["slides"] }),
  topic("t-pin", { title: "Weekly notes", pinned: true, tags: ["markets"], unread: true }),
  topic("t-old", { title: "Old question", archived: true, status: "resolved" }),
];
const channelView = (channel: ChannelSummary): ChannelView => ({ channel, topics: TOPICS, bots: [], mainBotId: "writer" });
const topicView = (topicId: string): TopicView => ({
  topic: { ...TOPICS.find((entry) => entry.id === topicId)!, channelId: CHANNEL.id, channelName: CHANNEL.name },
  items: [
    { kind: "post", id: "post:p1", text: "What happened today?", at: Date.now() - 90_000, targets: ["writer"], mentioned: false },
    { kind: "reply", id: "reply:1", botId: "writer", text: "Markets were calm. @Reader check sources.", at: Date.now() - 60_000 },
    { kind: "call", id: "call:1", botId: "writer", targets: ["reader"], at: Date.now() - 60_000 },
    { kind: "reply", id: "reply:2", botId: "reader", text: "Sources check out.", at: Date.now() - 30_000 },
  ],
  workers: [
    { botId: "writer", calledBy: "user", status: "ready_for_review", threads: [{ threadId: "thread-w1", title: "Gather news", status: "resolved", lastAt: Date.now() - 60_000 }], lastAt: Date.now() - 60_000 },
    { botId: "reader", calledBy: "writer", status: "working", threads: [], lastAt: Date.now() - 30_000 },
  ],
  mainBotId: "writer",
  decisions: [
    { at: Date.now() - 50_000, botId: "writer", kind: "choice", question: "Which chart?", answer: "Bar chart", by: "expiry" },
  ],
  lastSeenAt: Date.now() - 45_000,
});

/** A started shell whose Host runs and keeps channels in memory: `channel.save` adds or edits one, `channel.post` posts. */
function channelShell(calls: Call[], channels: ChannelSummary[], post: (params: any) => unknown = () => ({ topicId: "t-pin" })) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") {
          return { bots: BOTS, roles: [], models: [], channels: [], needsYou: 0, busy: false, ...(params?.botId ? mainThread(params.botId) : {}) };
        }
        if (method === "channel.list") return channels;
        if (method === "channel.view") return channelView(channels.find((channel) => channel.id === params.channelId)!);
        if (method === "channel.topic") return topicView(params.topicId);
        if (method === "channel.post") return post(params);
        if (method === "channel.similar") return params.text.includes("numbers") ? [{ topicId: "t-old", title: "Q3 numbers", archived: true, at: Date.now() - 86_400_000 }] : [];
        if (method === "channel.save") {
          const index = channels.findIndex((channel) => channel.id === params.id);
          const saved = { id: params.id, name: params.name, announcement: params.announcement ?? "", topics: 0, at: null, unread: false };
          if (index === -1) channels.unshift(saved);
          else channels[index] = saved;
          return null;
        }
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        return null;
      },
    },
  };
}

async function openApp(modules: ReturnType<typeof channelShell>) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor("id:conv-bot-writer");
  return app;
}

describe("Channels (ADR-0080)", () => {
  test("a channel lists what needs you first, filters by tag, and folds archived topics away", async () => {
    const calls: Call[] = [];
    const app = await openApp(channelShell(calls, [CHANNEL]));
    await app.waitFor("id:channel-row-channel-1");
    expect(app.accessibility("id:channel-row-channel-1")?.label).toBe("Desk, 2 topics, new replies");

    await app.press("id:channel-row-channel-1");
    await app.waitFor("id:channel-section");
    expect(app.accessibility("id:channel-row-channel-1")?.selected).toBe(true);
    expect(app.shows("id:conversation-section")).toBe(false);
    expect(app.shows("id:channel-announcement >> text:Announcement: Ship on Friday")).toBe(true);
    // A row is one control: its label says the status, and the latest reply shows as its first sentence.
    expect(app.accessibility("id:topic-row-t-need")?.label).toBe("Pick a chart, Needs you, 1 reply");
    expect(app.accessibility("id:topic-row-t-pin")?.label).toBe("Weekly notes, Ready for review, 1 reply, new replies");
    expect(app.shows("text:Writer: Markets were calm.")).toBe(true);
    expect(app.shows("id:topic-row-t-old")).toBe(false);
    expect(app.shows("text:1 archived topic")).toBe(true);

    await app.press("id:channel-tag-markets");
    expect(app.shows("id:topic-row-t-need")).toBe(false);
    expect(app.shows("id:topic-row-t-pin")).toBe(true);
    await app.press("id:channel-tag-all");
    expect(app.shows("id:topic-row-t-need")).toBe(true);

    // A Bot row leaves the channel.
    await app.press("id:conv-bot-writer");
    await app.waitFor("id:conversation-section");
    expect(app.shows("id:channel-section")).toBe(false);
  });

  test("a topic shows posts, replies, calls and who is on it; its thread opens in the right panel and the topic stays", async () => {
    const calls: Call[] = [];
    const app = await openApp(channelShell(calls, [CHANNEL]));
    await app.press("id:channel-row-channel-1");
    await app.press("id:topic-row-t-pin");
    await app.waitFor("id:topic-section");
    expect(calls.some((entry) => entry.method === "channel.topic" && entry.params.topicId === "t-pin")).toBe(true);
    expect(app.shows("id:topic-item-post:p1 >> text:What happened today?")).toBe(true);
    expect(app.accessibility("id:topic-item-call:1")?.label).toBe("Writer called Reader");
    // One card per speaker: Writer's reply and its call share a card, Reader's reply starts the next.
    expect(app.accessibility("id:topic-run-reply:1")?.label).toBe("Writer, 1 reply");
    expect(app.shows("id:topic-run-reply:1 >> id:topic-item-call:1")).toBe(true);
    expect(app.accessibility("id:topic-run-reply:2")?.label).toBe("Reader, 1 reply");
    // What was decided stays on the topic; a line marks where the owner stopped reading.
    expect(app.accessibility("id:topic-decision-0")?.label).toBe("Which chart?: Bar chart, default on expiry");
    expect(app.shows("id:topic-last-seen")).toBe(true);
    expect(app.shows("id:topic-worker-reader")).toBe(true);
    expect(app.shows("id:topic-pinned")).toBe(true);
    expect(app.accessibility("id:channel-composer-to")?.label).toBe("To Writer and Reader (working it)");

    await app.press("id:topic-thread-thread-w1");
    await app.waitUntil(() => calls.some((entry) => entry.method === "board.view" && entry.params?.threadId === "thread-w1"));
    expect(app.shows("id:topic-section")).toBe(true);

    await app.press("id:topic-back");
    await app.waitFor("id:channel-section");
  });

  test("a new topic calls the Bots it names, keeps its action id on retry, and opens", async () => {
    const calls: Call[] = [];
    let posts = 0;
    const app = await openApp(channelShell(calls, [CHANNEL], () => {
      posts += 1;
      if (posts === 1) throw Object.assign(new Error("Host restarting"), { code: "host_exited" });
      return { topicId: "t-pin" };
    }));
    await app.press("id:channel-row-channel-1");
    await app.waitFor("id:channel-composer-input");
    expect(app.accessibility("id:channel-composer-to")?.label).toBe("To Writer (Main Bot)");

    await app.press("id:channel-mention");
    await app.press("id:channel-mention-reader");
    expect(app.value("id:channel-composer-input")).toBe("@Reader ");
    await app.type("id:channel-composer-input", "check the numbers #markets");
    expect(app.accessibility("id:channel-composer-to")?.label).toBe("To Reader");
    await app.waitFor("id:channel-similar-t-old");
    expect(app.accessibility("id:channel-similar-t-old")?.label).toBe("Open similar topic: Q3 numbers");
    await app.press("id:channel-send");
    await app.waitFor("id:channel-composer-error");
    await app.press("id:channel-send");
    await app.waitFor("id:topic-section");

    const sent = calls.filter((entry) => entry.method === "channel.post").map((entry) => entry.params);
    expect(sent.length).toBe(2);
    expect(sent[0]).toMatchObject({ channelId: "channel-1", text: "@Reader check the numbers #markets", mentions: ["reader"] });
    expect(sent[1]).toEqual(sent[0]);
  });

  test("New Channel saves a name and an announcement and opens it; Archive asks first", async () => {
    const calls: Call[] = [];
    const channels: ChannelSummary[] = [];
    const app = await openApp(channelShell(calls, channels));
    await app.waitFor("id:channel-new");
    expect(app.shows("id:channel-list >> text:No channels yet")).toBe(true);

    await app.press("id:channel-new");
    await app.waitFor("id:channel-dialog");
    expect(app.accessibility("id:channel-dialog-save")?.disabled).toBe(true);
    await app.type("id:channel-dialog-name", "Research");
    await app.type("id:channel-dialog-announcement", "Cite sources");
    await app.press("id:channel-dialog-save");
    await app.waitFor("id:channel-section");
    expect(app.shows("id:channel-dialog")).toBe(false);

    const saved = calls.find((entry) => entry.method === "channel.save")!.params;
    expect(saved).toMatchObject({ name: "Research", announcement: "Cite sources" });
    await app.waitFor(`id:channel-row-${saved.id}`);
    expect(app.accessibility(`id:channel-row-${saved.id}`)?.selected).toBe(true);

    app.onDialog(() => "Cancel");
    await app.press("id:channel-more");
    await app.press("id:channel-archive");
    expect(calls.some((entry) => entry.method === "channel.archive")).toBe(false);
    app.onDialog(() => "Archive Channel");
    await app.press("id:channel-more");
    await app.press("id:channel-archive");
    await app.waitFor("id:board-section");
    expect(calls.filter((entry) => entry.method === "channel.archive").map((entry) => entry.params)).toEqual([{ id: saved.id }]);
  });
});
