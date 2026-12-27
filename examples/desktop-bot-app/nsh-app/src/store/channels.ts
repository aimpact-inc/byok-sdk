import { batch, resource, signal, untracked } from "nsh";
import type { BridgeMethods } from "../../../src/bridge/protocol.ts";
import type { ChannelSummary, ChannelView, SimilarTopic, TopicView } from "../../../src/host/channels/view.ts";
import { bridge } from "../bridge.ts";
import { BUSY_REREAD_MS, hostReady, stateHintCount } from "./host.ts";
import {
  allBotsPanel,
  leavePanelThread,
  navigate,
  route,
  selectedChannelId,
  selectedTopicId,
  setBoardShown,
  setBotSheet,
  setOverviewPanelBot,
  setSelectedChannelId,
  setSelectedTopicId,
} from "./navigation.ts";

/** The channel dialog's draft: `creating` is a new channel whose id the renderer made (reused on a retried save). */
export interface ChannelSheet {
  readonly creating: boolean;
  readonly channel: { readonly id: string; readonly name: string; readonly announcement: string };
}

const channelsReloadSignal = signal(0);
const channelRereadSignal = signal(0);
let channelRereadTimer: ReturnType<typeof setTimeout> | undefined;
/** The open channel dialog: a new channel, or the edit of one. */
const channelSheetSignal = signal<ChannelSheet | null>(null);
/** The post being sent per channel or topic, so a retry after a lost reply reuses its action id and adds no second post. */
const pendingChannelPosts = new Map<string, { readonly actionId: string; readonly text: string }>();

/** The channels of the sidebar, read while Bots mode shows, and again on each Host state hint and after a channel change. */
export const channelList = resource(
  () => (hostReady() && route().mode === "bots" ? { tick: stateHintCount() + channelsReloadSignal() } : false),
  async (): Promise<ChannelSummary[]> => await bridge.call("channel.list", undefined),
);

/** Reads again after {@link BUSY_REREAD_MS} while a Bot works, so its reply shows without a state hint. */
function rereadWhile(busy: boolean, aborted: boolean): void {
  if (!aborted && busy) channelRereadTimer = setTimeout(() => channelRereadSignal.update((n) => n + 1), BUSY_REREAD_MS);
}

/** The selected channel's `channel.view` while its topic list shows. The value names its channel. */
export const channelRead = resource(
  () => {
    const channelId = selectedChannelId();
    return hostReady() && route().mode === "bots" && channelId !== null && selectedTopicId() === null
      ? { channelId, tick: stateHintCount() + channelsReloadSignal() + channelRereadSignal() }
      : false;
  },
  async (source, info) => {
    clearTimeout(channelRereadTimer);
    const view = await bridge.call("channel.view", { channelId: source.channelId });
    rereadWhile(view.topics.some((topic) => topic.status === "working"), info.signal.aborted);
    return { channelId: source.channelId, view };
  },
);

/** The selected channel's view when the last read is its own. */
export function selectedChannelView(): ChannelView | undefined {
  const read = channelRead();
  return read !== undefined && read.channelId === selectedChannelId() ? read.view : undefined;
}

/** The selected topic's `channel.topic` (reading it marks its replies seen). The value names its topic. */
export const topicRead = resource(
  () => {
    const topicId = selectedTopicId();
    return hostReady() && route().mode === "bots" && selectedChannelId() !== null && topicId !== null
      ? { topicId, tick: stateHintCount() + channelsReloadSignal() + channelRereadSignal() }
      : false;
  },
  async (source, info) => {
    clearTimeout(channelRereadTimer);
    const view = await bridge.call("channel.topic", { topicId: source.topicId });
    rereadWhile(view.workers.some((worker) => worker.status === "working"), info.signal.aborted);
    return { topicId: source.topicId, view };
  },
);

/** The selected topic's view when the last read is its own. */
export function selectedTopicView(): TopicView | undefined {
  const read = topicRead();
  return read !== undefined && read.topicId === selectedTopicId() ? read.view : undefined;
}

/** Reads the channels and the open channel or topic again (Retry, and after a change). */
export function reloadChannels(): void {
  channelsReloadSignal.update((n) => n + 1);
}

/** Shows one channel's topics in the centre: All or the Bot's page leaves, and any Bot sheet closes. */
export function openChannel(channelId: string): void {
  batch(() => {
    // From a Bot's page the panel's thread was that Bot's, so it leaves; over the overview or a channel it stays.
    if (!untracked(allBotsPanel)) {
      leavePanelThread();
      setOverviewPanelBot(null);
    }
    if (route().mode !== "bots") navigate({ mode: "bots" });
    setBotSheet(null);
    setBoardShown(false);
    setSelectedChannelId(channelId);
    setSelectedTopicId(null);
  });
}

/** Shows one topic of the selected channel in the centre. */
export function openTopic(topicId: string): void {
  setSelectedTopicId(topicId);
}

/** Goes back from a topic to its channel's topic list. */
export function closeTopic(): void {
  batch(() => {
    setSelectedTopicId(null);
    reloadChannels();
  });
}

/**
 * Posts the owner's message: a new topic in a channel, or a follow-up in a topic. `mentions` are the Bots it calls. Returns
 * the topic; a new topic opens.
 */
export async function postToChannel(target: { readonly channelId: string } | { readonly topicId: string }, text: string, mentions: readonly string[]): Promise<string> {
  const key = "channelId" in target ? `channel:${target.channelId}` : `topic:${target.topicId}`;
  const pending = pendingChannelPosts.get(key);
  const post = pending !== undefined && pending.text === text ? pending : { actionId: crypto.randomUUID(), text };
  pendingChannelPosts.set(key, post);
  const { topicId } = await bridge.call("channel.post", { actionId: post.actionId, text, mentions: [...mentions], ...target });
  if (pendingChannelPosts.get(key) === post) pendingChannelPosts.delete(key);
  batch(() => {
    if ("channelId" in target && untracked(selectedChannelId) === target.channelId) setSelectedTopicId(topicId);
    reloadChannels();
  });
  return topicId;
}

/** Pins or unpins a topic. */
export async function pinTopic(topicId: string, pinned: boolean): Promise<void> {
  await bridge.call("channel.pinTopic", { topicId, pinned });
  reloadChannels();
}

/** Up to three topics of a channel that read like `text` (the Host scores titles and first posts), best first. */
export async function similarTopics(channelId: string, text: string): Promise<readonly SimilarTopic[]> {
  return bridge.call("channel.similar", { channelId, text });
}

/** Sets a topic's token budget, or clears it with `null`; raising or clearing it lets held posts go out. */
export async function setTopicBudget(topicId: string, budget: number | null): Promise<void> {
  await bridge.call("topic.setBudget", { topicId, budget });
  reloadChannels();
}

/** Archives a topic for good: the threads working it close, and the channel's topic list shows. */
export async function archiveTopic(topicId: string): Promise<void> {
  await bridge.call("channel.archiveTopic", { topicId });
  batch(() => {
    if (untracked(selectedTopicId) === topicId) setSelectedTopicId(null);
    reloadChannels();
  });
}

/** The open channel dialog, or null. */
export const channelSheet = () => channelSheetSignal();

/** Opens the channel dialog on a new channel, or on the edit of a listed one. */
export function openChannelSheet(request: { readonly mode: "new" } | { readonly mode: "edit"; readonly channelId: string }): void {
  if (untracked(channelSheetSignal) !== null) return;
  if (request.mode === "new") {
    channelSheetSignal.set({ creating: true, channel: { id: crypto.randomUUID(), name: "", announcement: "" } });
    return;
  }
  const channel = untracked(() => channelList()?.find((candidate) => candidate.id === request.channelId));
  if (channel === undefined) return;
  channelSheetSignal.set({ creating: false, channel: { id: channel.id, name: channel.name, announcement: channel.announcement } });
}

/** Closes the channel dialog `entry`; a saved new channel shows in the centre. A replaced entry changes nothing. */
export function closeChannelSheet(entry: ChannelSheet, saved: boolean): void {
  if (untracked(channelSheetSignal) !== entry) return;
  batch(() => {
    channelSheetSignal.set(null);
    if (saved) {
      reloadChannels();
      if (entry.creating) openChannel(entry.channel.id);
    }
  });
}

/** Saves the channel dialog's channel (`channel.save`). */
export async function saveChannel(channel: BridgeMethods["channel.save"]["params"]): Promise<null> {
  return await bridge.call("channel.save", channel);
}

/** Archives a channel for good with its topics; All shows instead. */
export async function archiveChannel(channelId: string): Promise<void> {
  await bridge.call("channel.archive", { id: channelId });
  batch(() => {
    if (untracked(selectedChannelId) === channelId) {
      setSelectedChannelId(null);
      setSelectedTopicId(null);
      setBoardShown(true);
    }
    reloadChannels();
  });
}
