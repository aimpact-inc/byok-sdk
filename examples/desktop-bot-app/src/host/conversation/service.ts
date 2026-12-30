/** What the owner sees of his Bots and their threads, and what he does with them. It checks what comes over the bridge. */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  type BotId, type Call, type ThreadId, type TurnView, type Views, BotError, botId, cardId, questionId, threadId, turnId,
} from '@byok-sdk/bot-collaboration';
import {
  type Reply, type Verdict, DEFAULT_COALESCE, DIRECT_OWNER, DREAM_HOUR, DREAM_MINUTE, asksOf, nextDreamAt, queueOf, reviewOf, toTitle,
} from '@byok-sdk/bot-collaboration/rules';
import { ScheduleUnfitError } from '@byok-sdk/host';
import { ByokCoreError, hash } from '@byok-sdk/kernel';
import type { ThreadMethods, TurnCancelResult } from '../../bridge/domains/thread.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { FullPicture, SeenThread, ThreadBoard } from '../bots/board.ts';
import { type ActionGroup, type BotsHost, type Roster, OWNER, mainThread } from '../bots/contract.ts';
import { type DesktopProduct, localTimeZones } from '../bots/product.ts';
import type { TopicNeedsYou } from '../channels/budget.ts';
import { isRemoteBridgeCaller, RemoteMethodForbiddenError } from '../connect/caller-origin.ts';
import { INSTALL_PLUGIN_ACTION } from '../plugins/creator-protocol.ts';
import type { CheckBotSkills } from '../settings/skills-controller.ts';
import { StoreConflictError, WidgetActionInputError, type HostStore, type NewBotDefaults } from '../store/store.ts';
import type { BotProfile, BotRow, WidgetPress } from '../store/types.ts';
import { compareNewestFirst, newestFirst, type ArtifactPlace } from '../threads/artifacts.ts';
import { activityOf, groupThreads } from '../threads/project.ts';
import { cardItem } from './cards.ts';
import type { ConversationBrand, ModelChoice } from './catalog.ts';
import { ChatReader, pageItem, type ChatReaderOptions } from './chat-reader.ts';
import { previewOf } from './chat.ts';
import { type BotSaveDeps, type BotSaveRefusal, saveBotRecord, selectedSkills, selectedToolsets } from './create-bot.ts';
import { memoryFilePath, readMemoryFiles, readMemoryNote } from './memory.ts';
import { cardCommand, threadCommand, titleCommand } from './refusal.ts';
import type { BoardView, BotMemory, InboxReview, ProviderLabel } from './types.ts';
import type { ArtifactItem, BotLibrary, BotPreview, BotView } from './view.ts';

/** Lone UTF-16 surrogates do not come back from SQLite as they went in. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** So often a new thread is tried while the settings of the models change. */
const OUTDATED_TRIES = 3;

export interface ConversationServiceOptions extends Omit<ChatReaderOptions, 'host' | 'store'> {
  readonly host: BotsHost;
  readonly store: HostStore;
  readonly board: Pick<ThreadBoard, 'current' | 'currentWith'>;
  readonly roster: Pick<Roster, 'save' | 'setMode' | 'archive'>;
  /** Which models can work in a new thread of a Bot. */
  readonly product: Pick<DesktopProduct, 'choice'>;
  readonly brand: Pick<ConversationBrand, 'roles'>;
  /** The models that a Bot can have now. */
  readonly models: () => readonly ModelChoice[];
  /** The models that only a thread can have. */
  readonly providers: () => readonly ModelChoice[];
  /** The folder with the homes of the Agents, one for each Bot. */
  readonly agentHomes: string;
  readonly checkToolsets: BotSaveDeps['checkToolsets'];
  readonly newBotDefaults: NewBotDefaults;
  /** A Bot with folders or files keeps a model that can take them. */
  readonly hasResources: (bot: string) => boolean;
  /** A Bot was archived: what the Host keeps for it outside of the store can go. */
  readonly archived: (bot: string) => Promise<void>;
  readonly deviceName: string;
  /** The topics that need the owner. */
  readonly topicNeedsYou: () => Promise<readonly TopicNeedsYou[]>;
}

export class ConversationService {
  readonly #chats: ChatReader;

  constructor(private readonly options: ConversationServiceOptions) {
    this.#chats = new ChatReader(options);
  }

  close(): void {
    this.#chats.close();
  }

  /** `board.view`: the rail, the threads of all Bots or of one, and one chat, all from the same moment. */
  async view(params: unknown): Promise<BoardView> {
    const { botId: bot, threadId: asked } = record(params, 'board.view');
    if ((bot !== null && typeof bot !== 'string') || (asked !== null && typeof asked !== 'string') || (bot === null && asked !== null)) {
      throw new BridgeError('invalid_params', 'board.view needs { botId: string | null, threadId: string | null }, threadId null without a Bot');
    }
    const { store, board, brand, deviceName } = this.options;
    const selected = store.bots().find(row => row.id === bot);
    const chat = selected && (asked === null ? mainThread(botId(selected.id)) : idOf(threadId, asked, 'threadId'));
    const picture = await (chat === undefined ? board.current() : board.currentWith(chat));
    const bots = await Promise.all(store.bots().map(row => this.#botView(row, picture)));
    const listed = new Set(bots.filter(({ archived }) => !archived).map(({ id }) => id));
    const all = [...picture.threads.values()];
    const groups = groupThreads(all.filter(thread => listed.has(thread.botId)), { omitIdle: true });
    const topicNeedsYou = await this.options.topicNeedsYou();
    const models = this.options.models();
    const providerLabels: readonly ProviderLabel[] = [...models, ...this.options.providers()].map(({ id, label }) => ({ key: id, label }));
    const summary = chat && picture.threads.get(chat);
    const seen = chat && picture.seen.get(chat);
    return {
      bots, roles: brand.roles, models, providerLabels, groups,
      ...(bot === null ? reviewsOf(picture, listed, Number(this.options.host.now())) : {}),
      needsYou: (groups.find(({ status }) => status === 'needs_you')?.total ?? 0) + topicNeedsYou.length,
      topicNeedsYou,
      ...(selected === undefined ? {} : {
        bot: {
          botId: selected.id,
          groups: groupThreads(all.filter(thread => thread.botId === selected.id)),
          threadProviders: await this.#threadProviders(botId(selected.id), providerLabels),
        },
      }),
      ...(summary && seen && summary.botId === selected?.id ? { thread: await this.#chats.read(picture, summary, seen) } : {}),
      busy: bots.some(({ state }) => state === 'working' || state === 'profile_updating' || state === 'runtime_unavailable'),
      deviceName,
    };
  }

  /** Makes a Bot with the id of the window, or edits one. */
  async saveBot(params: unknown, checkSkills: CheckBotSkills): Promise<null | BotSaveRefusal> {
    const value = record(params, 'bot.save');
    const { brand, roster, store, models, checkToolsets, newBotDefaults, hasResources, changed } = this.options;
    const preset = value.preset === undefined ? undefined : text(value.preset, 'preset');
    if (preset !== undefined && (LONE_SURROGATE.test(preset) || !brand.roles.some(role => role.id === preset))) {
      throw new BridgeError('invalid_params', `Unknown role preset: ${preset}`);
    }
    const profile: BotProfile = {
      id: idOf(botId, value.id, 'id'), name: text(value.name, 'name'), role: text(value.role, 'role'), persona: plainText(value.persona, 'persona'),
      model: text(value.model, 'model'), ...(preset === undefined ? {} : { preset }),
    };
    const toolsets = value.toolsets === undefined ? undefined : selectedToolsets(value.toolsets);
    const skills = value.skills === undefined ? undefined : selectedSkills(value.skills);
    const { autonomy } = value;
    if (autonomy !== undefined && autonomy !== 'auto' && autonomy !== 'observe') {
      throw new BridgeError('invalid_params', 'autonomy must be auto or observe');
    }
    return saveBotRecord({ roster, store, models, checkToolsets, checkSkills, newBotDefaults, hasResources, changed }, {
      profile,
      ...(toolsets === undefined ? {} : { toolsets, toolsetsRevision: text(value.toolsetsRevision, 'toolsetsRevision') }),
      ...(skills === undefined ? {} : { skills }),
      ...(skills === undefined && value.skillsRevision === undefined ? {} : { skillsRevision: text(value.skillsRevision, 'skillsRevision') }),
      ...(autonomy === undefined ? {} : { autonomy }),
    });
  }

  async archiveBot(params: unknown): Promise<null> {
    const id = text(record(params, 'bot.archive').id, 'id');
    await this.options.roster.archive(this.#bot(id));
    await this.options.archived(id);
    this.options.changed();
    return null;
  }

  async send(params: unknown): Promise<{ turnId: string }> {
    const value = record(params, 'thread.send');
    const [key, bot, thread, body] = [text(value.actionId, 'actionId'), text(value.botId, 'botId'), threadParam(value), text(value.text, 'text')];
    return this.#changing(() => threadCommand(async () => {
      await this.#checkThreadOf(bot, thread);
      return { turnId: await this.#say(thread, key, body) };
    }));
  }

  /** Gets a message ready in a thread. The caller tells the window. */
  async prepare(params: unknown): Promise<{ botId: string; threadId: string; text: string; turnId: string | null }> {
    const value = record(params, 'thread.prepare');
    const [requestId, bot, body] = [text(value.requestId, 'requestId'), text(value.botId, 'botId'), text(value.text, 'text')];
    if (value.send !== undefined && typeof value.send !== 'boolean') throw new BridgeError('invalid_params', 'send must be a boolean');
    if (value.threadId !== undefined && value.newThreadTitle !== undefined) {
      throw new BridgeError('invalid_params', 'thread.prepare takes threadId or newThreadTitle, not both');
    }
    let thread: string;
    if (value.newThreadTitle !== undefined) {
      ({ threadId: thread } = await this.openThread({ requestId, botId: bot, title: value.newThreadTitle }));
    } else {
      const known = value.threadId === undefined ? mainThread(idOf(botId, bot, 'botId')) : threadParam(value);
      await threadCommand(() => this.#checkThreadOf(bot, known));
      thread = known;
    }
    if (value.send !== true) return { botId: bot, threadId: thread, text: body, turnId: null };
    const sent = await this.send({ actionId: requestId, botId: bot, threadId: thread, text: body });
    return { botId: bot, threadId: thread, text: body, turnId: sent.turnId };
  }

  async clear(params: unknown): Promise<null> {
    const value = record(params, 'thread.clear');
    const [key, bot, thread] = [text(value.actionId, 'actionId'), text(value.botId, 'botId'), threadParam(value)];
    return this.#done(() => threadCommand(async () => {
      await this.#checkThreadOf(bot, thread);
      await this.options.host.command({ request: { key: `clear/${key}`, digest: hash(['clear', thread]) }, intent: { kind: 'clear_context', thread } });
    }));
  }

  async openThread(params: unknown): Promise<{ threadId: string }> {
    const value = record(params, 'thread.open');
    const [key, bot, name] = [text(value.requestId, 'requestId'), idOf(botId, value.botId, 'botId'), text(value.title, 'title')];
    const provider = value.provider === undefined ? null : text(value.provider, 'provider');
    this.#bot(bot);
    return this.#changing(() => titleCommand(async () => {
      const reply = await this.#untilCurrent({
        // A message that goes into the new thread at once has the same id.
        request: { key: `open/${key}`, digest: hash([bot, name, provider]) },
        intent: { kind: 'open_thread', bot, id: threadId(randomUUID()), forRoutine: false, title: toTitle(name), provider, availability: 'available' },
      });
      if (reply.kind !== 'thread') throw new Error(`A new thread was answered with ${reply.kind}`);
      return { threadId: reply.thread };
    }));
  }

  async renameThread(params: unknown): Promise<null> {
    const value = record(params, 'thread.rename');
    const [thread, name] = [threadParam(value), text(value.title, 'title')];
    return this.#done(() => titleCommand(async () => this.options.host.command({ intent: { kind: 'rename_thread', thread, title: toTitle(name) } })));
  }

  async closeThread(params: unknown): Promise<null> {
    const thread = threadParam(record(params, 'thread.close'));
    return this.#done(() => threadCommand(() => this.options.host.command({ intent: { kind: 'close_thread', thread } })));
  }

  async reopenThread(params: unknown): Promise<null> {
    const thread = threadParam(record(params, 'thread.reopen'));
    return this.#done(() => threadCommand(() => this.options.host.command({ intent: { kind: 'reopen_thread', thread } })));
  }

  /** `false`: the owner saw an older result, or the thread does not ask about one any more. */
  async reviewThread(params: unknown): Promise<boolean> {
    const value = record(params, 'thread.review');
    const { endSeq, action } = value;
    if (typeof endSeq !== 'number' || !isReviewChoice(action)) throw new BridgeError('invalid_params', 'thread.review needs { threadId, endSeq, action }');
    const thread = threadParam(value);
    return this.#changing(async () => {
      const seen = (await this.options.board.currentWith(thread)).seen.get(thread);
      const review = seen && reviewOf(seen.view.thread, seen.live);
      if (!seen || !review || seen.view.thread.last?.at !== endSeq) return false;
      if (action !== 'resume' && seen.live.approval !== null) return false;
      try {
        await this.options.host.command({ intent: { kind: 'review_thread', thread, live: seen.live, result: review.result, choice: action } });
        return true;
      } catch (error) {
        if (error instanceof BotError && error.refusal === 'not_for_review') return false;
        throw error;
      }
    });
  }

  async markViewed(params: unknown): Promise<null> {
    const thread = threadParam(record(params, 'thread.markViewed'));
    const { host: { tenant, views, command } } = this.options;
    return this.#done(() => threadCommand(async () => {
      const { thread: { last } } = await views.thread(tenant, OWNER, thread);
      if (last !== null) await command({ intent: { kind: 'view_thread', thread, result: last.turn } });
    }));
  }

  async forward(params: unknown): Promise<{ turnId: string }> {
    const value = record(params, 'thread.forward');
    const [key, bot, thread] = [text(value.actionId, 'actionId'), text(value.botId, 'botId'), threadParam(value)];
    const [itemKey, toBot] = [text(value.itemKey, 'itemKey'), text(value.toBotId, 'toBotId')];
    const to = idOf(threadId, value.toThreadId, 'toThreadId');
    if (value.note !== undefined && typeof value.note !== 'string') throw new BridgeError('invalid_params', 'note must be a string');
    const note = value.note === undefined || value.note.trim() === '' ? null : value.note;
    return this.#changing(() => threadCommand(async () => {
      await this.#checkThreadOf(toBot, to);
      const what = await this.#said(bot, thread, itemKey);
      const reply = await this.options.host.command({
        request: { key: `forward/${key}`, digest: hash([itemKey, to, note]) },
        intent: { kind: 'forward', thread: to, new: newTurn(), audience: DIRECT_OWNER, what, note },
      });
      if (reply.kind !== 'turn') throw new Error(`A forward was answered with ${reply.kind}`);
      return { turnId: reply.turn };
    }));
  }

  async cancel(params: unknown): Promise<TurnCancelResult> {
    const turn = idOf(turnId, record(params, 'thread.cancel').turnId, 'turnId');
    const { host: { tenant, turns, now } } = this.options;
    return this.#changing(() => threadCommand(() => turns.cancelTurn(tenant, OWNER, turn, now())));
  }

  /** What an extension does and what installs something is only decided at this computer. */
  async decideCard(params: unknown): Promise<null> {
    // Only the first step of a call knows where it comes from.
    const isRemote = isRemoteBridgeCaller();
    const { cardId: id, decision, always } = decisionOf(params);
    const { host: { tenant, views, turns, command }, groups } = this.options;
    return this.#done(() => cardCommand(async () => {
      const card = await turns.bots.card(tenant, id);
      if (card === null) throw new BotError('not_found');
      const { bot } = await views.locate(tenant, OWNER, { turn: card.about.turn });
      const { name } = card.proposal.action;
      const isOurs = card.proposal.kind === 'rule' || (!name.includes('/') && groups.some(({ actions }) => actions.some(({ definition }) => definition.about.name === name)));
      if (isRemote && (!isOurs || name === INSTALL_PLUGIN_ACTION)) throw new RemoteMethodForbiddenError('desktop');
      if (decision === 'confirmed') this.#checkShown(cardItem({ card, end: await turns.bots.cardEnd(tenant, id) }, null, groups, bot), bot);
      const verdict: Verdict = decision === 'rejected' ? 'reject' : always ? 'approve_always' : 'approve';
      await command({ intent: { kind: 'decide_card', card: id, new: newTurn(), by: OWNER, shown: card.digest, verdict } });
    }));
  }

  async cancelCard(params: unknown): Promise<null> {
    const card = idOf(cardId, record(params, 'thread.cancelCard').cardId, 'cardId');
    return this.#done(async () => {
      try {
        await this.options.host.command({ intent: { kind: 'cancel_action', card, new: newTurn(), by: OWNER } });
      } catch (error) {
        throw error instanceof BotError ? new BridgeError('invalid_params', `card_not_running: ${error.message}`) : error;
      }
    });
  }

  /** The answer to a question, or a press on a button of a widget. */
  async act(params: unknown): Promise<{ turnId: string } | null> {
    const value = record(params, 'thread.act');
    if (Object.keys(value).length !== 5 || !Object.hasOwn(value, 'values')) {
      throw new BridgeError('invalid_params', 'thread.act needs botId, itemKey, action, actionKey and values');
    }
    const [bot, itemKey, action, actionKey] = [text(value.botId, 'botId'), text(value.itemKey, 'itemKey'), text(value.action, 'action'), text(value.actionKey, 'actionKey')];
    if (itemKey.startsWith('q')) {
      const values = record(value.values, 'Question action values');
      if (action !== 'answer' || Object.keys(values).length !== 1) throw new BridgeError('invalid_params', 'A question action must be answer with { answer }');
      const [question, answer] = [idOf(questionId, itemKey.slice(1), 'questionId'), text(values.answer, 'answer')];
      return this.#done(() => threadCommand(() => this.options.host.command({ intent: { kind: 'answer', question, new: newTurn(), by: OWNER, answer } })));
    }
    if (!itemKey.startsWith('w')) throw new BridgeError('invalid_params', 'Unknown conversation item kind');
    return this.#changing(async () => {
      let press: WidgetPress;
      try {
        press = this.options.store.recordWidgetAction({ botId: bot, widgetId: itemKey, action, actionKey, values: value.values });
      } catch (error) {
        throw error instanceof WidgetActionInputError ? new BridgeError('invalid_params', error.message) : error;
      }
      return { turnId: press.turn ?? await threadCommand(() => this.#press(press)) };
    });
  }

  /** Sends the presses again that the Host has perhaps not got before the app closed. */
  async resendPresses(): Promise<void> {
    for (const press of this.options.store.pendingWidgetActions()) {
      try {
        await this.#press(press);
      } catch (error) {
        // The owner can press the button again.
        if (!(error instanceof BotError)) throw error;
      }
    }
  }

  /** An archived Bot keeps its memory. */
  async memory(params: unknown): Promise<BotMemory> {
    const input = record(params, 'bot.memory');
    const bot = this.#bot(text(input.botId, 'botId'));
    const asked = input.note === undefined || input.note === null ? undefined : text(input.note, 'note');
    const home = path.join(this.options.agentHomes, bot);
    const files = await readMemoryFiles(home);
    const { dreaming, tenant } = this.options.host;
    const dream = await dreaming.get(tenant, bot);
    const last = await dreaming.lastRecord(tenant, bot);
    const next = nextDreamAt(dream);
    let note: BotMemory['note'];
    if (asked !== undefined) {
      note = await readMemoryNote(home, files.notes?.files ?? [], asked).catch(() => undefined);
      if (note === undefined) throw new BridgeError('invalid_params', `Bot ${bot} has no note ${asked}`);
    }
    return {
      ...files,
      ...(note === undefined ? {} : { note }),
      schedule: {
        on: dream.state.kind === 'enabled',
        ...(dream.state.schedule ?? { hour: DREAM_HOUR, minute: DREAM_MINUTE, tz: localTimeZones()[0] ?? 'UTC' }),
      },
      lastDream: last && {
        outcome: last.outcome, reason: last.reason, template: last.template, fallback: last.fallback, report: last.report, at: new Date(last.at).toISOString(),
      },
      nextDream: next === null ? null : new Date(next).toISOString(),
    };
  }

  async setDreaming(params: unknown): Promise<BotMemory> {
    const { botId: id, on, hour, minute, timeZone } = record(params, 'bot.setDreaming');
    if (typeof on !== 'boolean' || typeof hour !== 'number' || typeof minute !== 'number' || typeof timeZone !== 'string') {
      throw new BridgeError('invalid_params', 'bot.setDreaming needs { botId, on, hour, minute, timeZone }');
    }
    const bot = this.#bot(text(id, 'botId'));
    const { dreaming, tenant, now } = this.options.host;
    await this.#done(async () => {
      try {
        if (on) await dreaming.enable(tenant, OWNER, bot, { hour, minute, tz: timeZone }, now());
        else await dreaming.disable(tenant, OWNER, bot);
      } catch (error) {
        throw error instanceof ScheduleUnfitError || error instanceof BotError ? new BridgeError('invalid_params', error.message) : error;
      }
    });
    return this.memory({ botId: bot });
  }

  /** For the shell, which opens the file. The window names only the Bot, so it can open nothing else. */
  async memoryFile(params: unknown): Promise<{ path: string }> {
    const bot = this.#bot(text(record(params, 'bot.memoryFile').botId, 'botId'));
    const file = await memoryFilePath(path.join(this.options.agentHomes, bot));
    if (file === null) throw new BridgeError('method_failed', `Bot ${bot} has no MEMORY.md`);
    return { path: file };
  }

  /** Also for an archived Bot. */
  async library(params: unknown): Promise<BotLibrary> {
    const bot = this.#bot(text(record(params, 'bot.library').botId, 'botId'));
    const { store, board } = this.options;
    const byThread = new Map<string, (ArtifactPlace & { readonly item: ArtifactItem })[]>();
    const add = ({ at, threadId: thread }: { readonly at: number; readonly threadId: string }, item: ArtifactItem) => {
      byThread.set(thread, [...byThread.get(thread) ?? [], { at, key: item.key, item }]);
    };
    for (const widget of store.widgets(bot)) add(widget, this.#chats.widgetItem(bot, widget));
    for (const report of store.reports(bot)) add(report, this.#chats.reportItem(report));
    for (const page of store.pages(bot)) add(page, pageItem(page));
    const picture = await board.current();
    const threads = [...byThread].map(([id, artifacts]) => ({ id, artifacts: newestFirst(artifacts) })).sort((a, b) => {
      const [first, other] = [a.artifacts[0], b.artifacts[0]];
      return first && other ? compareNewestFirst(first, other) : 0;
    });
    return {
      botId: bot,
      threads: await Promise.all(threads.map(async ({ id, artifacts }) => ({
        threadId: id, title: await this.#chats.titleOf(picture, threadId(id)), artifacts: artifacts.map(({ item }) => item),
      }))),
    };
  }

  async #botView(row: BotRow, picture: FullPicture): Promise<BotView> {
    const known = picture.bots.get(row.id)?.view;
    const threads = [...picture.threads.values()].filter(thread => thread.botId === row.id);
    const last = known && previewOf(known.main.thread, await this.#lastSaid(known.main.thread.id, known.latest));
    const activity = activityOf(threads);
    return {
      ...row,
      ...stateOf(row, known?.hasWork, [...picture.seen.values()].filter(({ view }) => view.thread.bot === row.id)),
      ...(last === undefined ? {} : { last }),
      pendingApprovals: threads.reduce((sum, { approvals }) => sum + approvals.length, 0),
      mainThreadId: mainThread(botId(row.id)),
      ...(activity === undefined ? {} : { activity }),
    };
  }

  /** The nights in which a Bot tidies its memory are not in the chat. */
  async #lastSaid(thread: ThreadId, latest: TurnView | null): Promise<TurnView | null> {
    const { host: { tenant, views } } = this.options;
    let turn = latest;
    while (turn?.turn.source.kind === 'dream') {
      const page: Awaited<ReturnType<Views['turns']>> = await views.turns(tenant, OWNER, thread, { before: turn.turn.ordinal }, 1);
      turn = page.items[0] ?? null;
    }
    return turn;
  }

  async #threadProviders(bot: BotId, labels: readonly ProviderLabel[]): Promise<readonly ProviderLabel[]> {
    const { host: { tenant }, product } = this.options;
    const { models } = await product.choice(tenant, bot);
    return models.map(({ id }) => labels.find(({ key }) => key === id) ?? { key: id, label: id });
  }

  /** @throws {StoreConflictError} for a Bot that nobody made. */
  #bot(id: string): BotId {
    if (!this.options.store.bots().some(bot => bot.id === id)) throw new StoreConflictError(`Unknown Bot ${id}`);
    return botId(id);
  }

  async #checkThreadOf(bot: string, thread: ThreadId): Promise<void> {
    const { host: { tenant, views } } = this.options;
    const { thread: { bot: owner } } = await views.thread(tenant, OWNER, thread);
    if (owner !== bot) throw new BridgeError('invalid_params', 'thread_bot_mismatch: The thread belongs to another Bot');
  }

  async #said(bot: string, thread: ThreadId, itemKey: string): Promise<Extract<Call['intent'], { kind: 'forward' }>['what']> {
    const [, kind, id, index] = /^([ia])(.+?)(?:\/(\d+))?$/u.exec(itemKey) ?? [];
    const nothing = new BridgeError('invalid_params', 'message_not_found: This thread has no such message');
    if (kind === undefined || id === undefined) throw nothing;
    const { view: { turn, answer }, ...at } = await this.#chats.turn(idOf(turnId, id, 'itemKey'));
    if (at.bot !== bot || at.thread !== thread) throw nothing;
    if (kind === 'a') {
      if (answer === null) throw nothing;
      return { kind: 'reply', turn: turn.id, text: answer.text };
    }
    const message = turn.source.kind === 'owner' ? turn.source.messages[Number(index)] : undefined;
    if (message === undefined) throw nothing;
    return { kind: 'message', turn: turn.id, id: message.id };
  }

  #say(thread: ThreadId, key: string, body: string): Promise<string> {
    const { host: { tenant, turns, now } } = this.options;
    const id = newTurn();
    return turns.say(tenant, OWNER, {
      thread, new: id, request: { key, digest: hash([thread, body]) }, coalesce: DEFAULT_COALESCE,
      message: { id, text: body, quoted: [], images: [], receivedAt: Number(now()) },
    }, now());
  }

  /** @throws {BotError} when the thread takes no message. The press is forgotten then. */
  async #press({ key, thread, text: body }: WidgetPress): Promise<string> {
    const { store } = this.options;
    try {
      const turn = await this.#say(threadId(thread), key, body);
      store.bindWidgetAction(key, turn);
      return turn;
    } catch (error) {
      if (error instanceof BotError) store.forgetWidgetAction(key);
      throw error;
    }
  }

  /** The owner confirms only what the card shows him now. */
  #checkShown({ subject }: ReturnType<typeof cardItem>, bot: string): void {
    if (subject.kind === 'plugin_install' && subject.gone) throw new BridgeError('invalid_params', 'card_preview_invalid: The plugin is not there');
    if (subject.kind === 'unknown') throw new BridgeError('invalid_params', `card_action_unknown: ${subject.action} cannot be shown, and so not be confirmed`);
    if (subject.kind !== 'extension' || subject.report === undefined) return;
    const { reportId, rev } = subject.report;
    const report = this.options.store.report(bot, reportId);
    if (report === undefined) throw new BridgeError('invalid_params', `report_not_found: The report ${reportId} is gone`);
    if (report.record.rev !== rev) {
      throw new BridgeError('invalid_params', `report_revision_changed: The report ${reportId} is at ${report.record.rev} and not at ${rev} any more`);
    }
  }

  /** The models can change between the choice and the command. */
  async #untilCurrent(call: Call): Promise<Reply> {
    for (let tries = 1; ; tries += 1) {
      try {
        return await this.options.host.command(call);
      } catch (error) {
        if (!(error instanceof BotError) || error.code !== 'outdated' || tries === OUTDATED_TRIES) throw error;
      }
    }
  }

  async #changing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } finally {
      this.options.changed();
    }
  }

  async #done(work: () => Promise<unknown>): Promise<null> {
    await this.#changing(work);
    return null;
  }
}

/** `hasWork` is `undefined` for a Bot that the Host does not have yet. */
function stateOf({ archived }: BotRow, hasWork: boolean | undefined, threads: readonly SeenThread[]): Pick<BotView, 'state' | 'reason'> {
  if (archived) return { state: 'archived' };
  const block = threads.flatMap(({ view }) => queueOf(view.thread)).find(queued => queued.block !== null)?.block;
  if (block) return { state: 'runtime_unavailable', reason: block.kind === 'no_offer' ? block.reason : block.kind };
  if (hasWork === undefined) return { state: 'profile_updating' };
  if (threads.some(({ view }) => asksOf(view.thread).some(({ kind }) => kind === 'question'))) return { state: 'waiting' };
  return { state: hasWork ? 'working' : 'idle' };
}

/** The results that the owner is asked about, those that he has not parked first and the oldest of them first. */
function reviewsOf({ seen, threads }: FullPicture, listed: ReadonlySet<string>, now: number): Pick<BoardView, 'reviews' | 'nextReviewAt'> {
  const reviews: InboxReview[] = [];
  const later: number[] = [];
  for (const { view: { thread }, live } of seen.values()) {
    const review = reviewOf(thread, live);
    const row = threads.get(thread.id);
    if (!review || !row || thread.last === null || !listed.has(thread.bot)) continue;
    const isParked = review.due === null;
    if (!isParked && row.approvals.length > 0) continue;
    if (review.due !== null && review.due > now) later.push(review.due);
    else reviews.push({ threadId: thread.id, botId: thread.bot, title: row.title ?? '', parked: isParked, endSeq: thread.last.at });
  }
  reviews.sort((a, b) => Number(a.parked) - Number(b.parked) || a.endSeq - b.endSeq);
  return { ...(reviews.length === 0 ? {} : { reviews }), ...(later.length === 0 ? {} : { nextReviewAt: Math.min(...later) }) };
}

const newTurn = () => turnId(randomUUID());

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') throw new BridgeError('invalid_params', `${name} must be a non-empty string`);
  return value;
}

/** It may be empty. */
function plainText(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new BridgeError('invalid_params', `${name} must be a string`);
  return value;
}

function record(params: unknown, method: string): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new BridgeError('invalid_params', `${method} needs an object`);
  return params as Record<string, unknown>;
}

function idOf<Id>(make: (value: string) => Id, value: unknown, name: string): Id {
  try {
    return make(text(value, name));
  } catch (error) {
    throw error instanceof ByokCoreError ? new BridgeError('invalid_params', `${name} is not an id`) : error;
  }
}

const threadParam = (value: Record<string, unknown>): ThreadId => idOf(threadId, value.threadId, 'threadId');

type ReviewChoice = ThreadMethods['thread.review']['params']['action'];
const isReviewChoice = (value: unknown): value is ReviewChoice => value === 'close' || value === 'park' || value === 'later' || value === 'resume';

function decisionOf(params: unknown) {
  const { cardId: id, decision, always = false, ...others } = record(params, 'thread.decideCard');
  if (Object.keys(others).length > 0 || (decision !== 'confirmed' && decision !== 'rejected') || typeof always !== 'boolean') {
    throw new BridgeError('invalid_params', 'thread.decideCard takes { cardId, decision: confirmed | rejected, always?: boolean }');
  }
  if (always && decision !== 'confirmed') throw new BridgeError('invalid_params', 'always needs the decision confirmed');
  return { cardId: idOf(cardId, id, 'cardId'), decision, always };
}
