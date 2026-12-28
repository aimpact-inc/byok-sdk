import { t } from "../../i18n.ts";
import { cleanup, computed, effect, keymap, reduceMotion, resource, signal, Text, untracked, View, type InputRef } from "nsh";
import { shortcutLabel, voiceSettingsSystem } from "../../desktop.ts";
import { headerCommand, openSettings, openThread, openVoiceSettings, readSkills, reopenThread, sendMessage, setComposerFocused, stopSelectedTurn } from "../../store.ts";
import { threadErrorText } from "../threads/copy.ts";
import { clearComposerFill, clearReply, composerFill, quoteSnippet, replyDraft, replyRequests, withQuote } from "./messageActions.ts";
import { matchSkills, matchThreads, slashQuery, threadQuery, type MentionTarget } from "../threads/mention.ts";
import { createCommand } from "./command.ts";
import { ComposerModelPicker, ComposerPlusMenu, type SkillOption } from "./ComposerTools.tsx";
import { Alert, AlertDescription, Button, Icon, InputGroupTextarea, Tooltip, trackOverlay, type IconName } from "../../ui/index.ts";
import { createVoiceInput, type VoiceProblem } from "./voice.ts";
import { cn } from "../../ui/index.ts";

export interface ComposerProps {
  botId: string;
  /** The thread shown: the message goes here unless the owner `@`s another one. */
  threadId: string;
  /**
   * The thread shown is closed (ADR-057 D7): the owner's message to it reopens it first, as `thread.reopen` and then
   * `thread.send`, two owner commands. A retry after the reopen finds the thread open and only sends.
   */
  closed: boolean;
  /** The Bot's other open threads, most recent first: what `@` completes (DESIGN.md §25). */
  mentionTargets: readonly MentionTarget[];
  /** Open Turns, oldest first: the oldest is the one running, later ones wait behind it. */
  cancellable: readonly string[];
  /** The Bot is archived. */
  archived: boolean;
  /** The Host runs: commands can reach it. */
  hostRunning: boolean;
  /** The Bot's name (the placeholder "回复 Captain…"), its own model (what its main runs on without an override) and its skills. */
  bot: { readonly name: string; readonly model: string; readonly skills?: readonly string[] };
  /** The owner's likely next messages the thread's last reply ended with, listed over the field. */
  suggested?: SuggestedMessages;
}

/** The next messages one reply suggests, most likely first. */
export interface SuggestedMessages {
  readonly replyKey: string;
  readonly messages: readonly string[];
}

/** One row of the list over the field: a thread `@` sends to, or a skill `/` starts the message with. */
type Completion =
  | { readonly kind: "thread"; readonly start: number; readonly items: readonly MentionTarget[] }
  | { readonly kind: "skill"; readonly start: number; readonly items: readonly SkillOption[] };

/** The keys the completion list takes from the field while it shows (DESIGN.md §25). */
const COMPLETION_KEYS = ["up", "down", "enter", "tab", "escape"] as const;

/**
 * The message box (owner 2026-12-07, boards P-Chat / P-ComposerPlus / P-ComposerSlash / P-ComposerAt): a wide rounded
 * surface with the field on top and one row under it, + at the left (a file, a folder, the Bot's tools and skills), the
 * model and 思考深度 at the right, then the one square button: Send while no Turn runs, Stop while one does. Return sends
 * (also while a Turn runs: the message waits behind it), Shift-Return adds a line; Stop, like Escape, cancels the oldest
 * open Turn through the store's `stopSelectedTurn`. A send keeps its action id until it succeeds, so a retry of the same
 * text to the same thread is the same command to the Host; editing the text or the target starts a new one.
 *
 * `@` completes the Bot's other open threads (DESIGN.md §25): choosing one makes it the message's target, shown above the
 * field as a pill, and the message goes straight to that thread while the centre stays where it is. `/` (or the + menu)
 * picks one of the Bot's skills: it shows as a pill too, and the message is sent starting with `/<skill name>`, which the AI
 * reads as "use this skill".
 *
 * The mic left of Send is voice input (ADR-0074), where the computer recognizes speech: what the person says goes into the
 * field as it is recognized, after the text already there, and the row under the field becomes 正在听 with Cancel and
 * Done. Nothing is sent by voice: Done (or Return) ends listening and leaves the text to check; Cancel (or Escape) puts the
 * draft back; typing ends listening and keeps the field as it is. A session that could not listen says why under the box,
 * with the system settings page to open when a permission is off.
 *
 * The next messages the thread's last reply suggested (owner 2026-12-28) are listed over the box, right under the reply,
 * one button each. A press sends that message to this thread as it stands and leaves the draft in the field alone.
 */
export function Composer(props: ComposerProps) {
  let field: InputRef | undefined;
  const text = signal("");
  const focused = signal(false);
  const target = signal<MentionTarget | null>(null);
  const skill = signal<SkillOption | null>(null);
  const sentTo = signal<MentionTarget | null>(null);
  const highlight = signal(0);
  /** The text an Escape closed the list at: it stays closed until the text changes. */
  const dismissedAt = signal<string | null>(null);
  // The Bot's skills, read the first time `/` or the + menu asks for them, and again when the library changes.
  const skillsWanted = signal(false);
  const wantSkillsFor = (value: string) => {
    if (slashQuery(value) !== null && !skillsWanted()) skillsWanted.set(true);
  };
  const pending = signal<{ actionId: string; text: string; threadId: string } | null>(null);
  /** Counts each change of the draft (its text or target), so a send that ends late leaves a newer draft alone. */
  let draftRevision = 0;
  const setDraftTarget = (next: MentionTarget | null) => {
    draftRevision += 1;
    target.set(next);
  };
  const setDraftSkill = (next: SkillOption | null) => {
    draftRevision += 1;
    skill.set(next);
  };
  const command = createCommand(threadErrorText);
  const notice = signal<{ text: string; error: boolean } | null>(null);
  const voice = createVoiceInput({
    read: text,
    write: (next) => {
      draftRevision += 1;
      text.set(next);
      wantSkillsFor(next);
      if (next !== "") {
        sentTo.set(null);
        notice.set(null);
      }
    },
  });
  cleanup(() => {
    setComposerFocused(false);
    field = undefined;
  });
  const disabled = () => props.archived || !props.hostRunning;
  const running = () => props.cancellable.length > 0 && !props.archived;
  // A bubble's Reply quotes its message above this thread's field and puts the caret here.
  const reply = () => replyDraft(props.botId, props.threadId);
  /** The reply a message was sent after: its list stays away while the view that shows the message is on its way. */
  const answered = signal<string | null>(null);
  const offered = (): readonly string[] => {
    const next = props.suggested;
    return next === undefined || next.replyKey === answered() || disabled() ? [] : next.messages;
  };
  const sendSuggestion = async (message: string) => {
    if (command.busy() || disabled()) return;
    // The pressed button leaves with the list, so the focus goes to the field.
    if (await deliver(message, props.threadId)) field?.focus();
  };
  effect(() => {
    if (replyRequests() > 0 && reply() !== null) untracked(() => field?.focus());
  });
  // A starter task (DESIGN.md §31) replaces the draft, a prepared message (#3291) goes below it; the owner still sends it.
  effect(() => {
    const fill = composerFill(props.botId, props.threadId);
    if (fill === null) return;
    untracked(() => {
      draftRevision += 1;
      const draft = text();
      const next = fill.keep === true && draft.trim() !== "" ? `${draft.trimEnd()}\n\n${fill.text}` : fill.text;
      text.set(next);
      wantSkillsFor(next);
      clearComposerFill(fill);
      field?.focus();
    });
  });
  const stopping = () => headerCommand().running === "stop";

  const library = resource(() => (skillsWanted() && props.hostRunning ? props.botId : false), async () => await readSkills());
  const skills = (): readonly SkillOption[] | undefined => {
    const view = library();
    if (view === undefined) return library.error() === undefined ? undefined : [];
    const own = new Set(props.bot.skills ?? []);
    return view.skills.flatMap((entry) => (entry.status === "verified" && own.has(entry.id)
      ? [{ id: entry.id, name: entry.name, description: entry.description }] : []));
  };
  const completion = (): Completion | null => {
    if (disabled() || dismissedAt() === text()) return null;
    const slash = slashQuery(text());
    if (slash !== null) {
      return { kind: "skill", start: slash.start, items: matchSkills(skills() ?? [], slash.query) };
    }
    const at = threadQuery(text());
    return at === null ? null : { kind: "thread", start: at.start, items: matchThreads(props.mentionTargets, at.query) };
  };
  const matches = () => completion()?.items ?? [];
  const selectedIndex = () => {
    const count = matches().length;
    return count === 0 ? 0 : Math.min(highlight(), count - 1);
  };
  const completionQueryKey = () => {
    const slash = slashQuery(text());
    if (slash !== null) return `/${slash.start}:${slash.query}`;
    const at = threadQuery(text());
    return at === null ? "" : `@${at.start}:${at.query}`;
  };
  const slashing = () => focused() && completion()?.kind === "skill";
  // `@` always answers, even with nothing to pick, so the user sees what `@` is for (owner 2026-12-08). With no thread
  // to offer, only a bare `@` does: typing on means the `@` was just text.
  const mentioning = () => focused() && completion()?.kind === "thread"
    && (props.mentionTargets.length > 0 || threadQuery(text())?.query === "");
  // Memoize boolean keymap gates so boardView refreshes and query edits do not
  // unbind and rebind with new IDs while active; the platform matches IDs asynchronously.
  const completing = computed(() => focused() && matches().length > 0);
  const emptyCompletion = computed(() => !completing() && (slashing() || mentioning()));
  trackOverlay(completing);
  effect(() => {
    // A new query starts at its first row.
    completionQueryKey();
    untracked(() => {
      if (highlight() !== 0) highlight.set(0);
    });
  });

  const choose = (index: number) => {
    const current = completion();
    if (current === null) return;
    if (current.kind === "thread") {
      const item = current.items[index];
      if (item === undefined) return;
      setDraftTarget(item);
      sentTo.set(null);
      text.set(text().slice(0, current.start));
    } else {
      const item = current.items[index];
      if (item === undefined) return;
      // The `/query` becomes the pill; the rest of the text stays.
      setDraftSkill(item);
      text.set(text().slice(0, current.start).trimEnd());
    }
    field?.focus();
  };
  const move = (step: number) => {
    const count = matches().length;
    if (count === 0) return;
    highlight.set((selectedIndex() + step + count) % count);
  };
  // While the list shows, its keys come before the field's own (Return chooses instead of sending).
  effect(() => {
    if (!completing()) return;
    const handlers: Record<(typeof COMPLETION_KEYS)[number], () => void> = {
      up: () => move(-1),
      down: () => move(1),
      enter: () => choose(selectedIndex()),
      tab: () => choose(selectedIndex()),
      escape: () => dismissedAt.set(text()),
    };
    const unbind = keymap.bind(handlers, { when: "always", overFocused: true });
    cleanup(unbind);
  });
  // Escape while listening puts the draft back as it was (Cancel).
  effect(() => {
    if (!voice.listening()) return;
    const unbind = keymap.bind({ escape: () => voice.cancel() }, { when: "always", overFocused: true });
    cleanup(unbind);
  });
  // A list with nothing to pick still closes with Escape; Return sends as usual.
  effect(() => {
    if (!emptyCompletion()) return;
    const unbind = keymap.bind({ escape: () => dismissedAt.set(text()) }, { when: "always", overFocused: true });
    cleanup(unbind);
  });

  /** The message as sent: a chosen skill leads it as `/<name>`. */
  const message = () => {
    const picked = skill();
    if (picked === null) return text();
    return text() === "" ? `/${picked.name}` : `/${picked.name} ${text()}`;
  };
  /** Sends `outgoing` to a thread, reopening the one shown first when it is closed; true once the Host took it. */
  const deliver = async (outgoing: string, threadId: string): Promise<boolean> => {
    const current = pending();
    const action =
      current !== null && current.text === outgoing && current.threadId === threadId
        ? current
        : { actionId: crypto.randomUUID(), text: outgoing, threadId };
    pending.set(action);
    const here = action.threadId === props.threadId;
    const reopen = props.closed && here;
    const replyKey = props.suggested?.replyKey;
    const sent = await command.run(async () => {
      if (reopen) await reopenThread(action.threadId);
      await sendMessage({ actionId: action.actionId, botId: props.botId, threadId: action.threadId, text: action.text });
    });
    if (sent) {
      pending.set(null);
      if (here && replyKey !== undefined) answered.set(replyKey);
    }
    return sent;
  };
  const send = async () => {
    const to = target();
    const quoted = reply();
    const revision = draftRevision;
    const threadId = to?.threadId ?? props.threadId;
    const typed = text();
    const sent = await deliver(quoted === null ? message() : withQuote(quoted, message()), threadId);
    if (sent) {
      // The field stays editable during a slow send: text typed since then is a new message, not the one sent.
      if (text() === typed) {
        text.set("");
      }
      if (quoted !== null) clearReply(quoted);
      // Only the draft that was sent loses its pills: ones chosen since then stay.
      if (draftRevision === revision) {
        target.set(null);
        skill.set(null);
      }
      if (to !== null) sentTo.set(to);
    }
  };
  const trySend = () => {
    if (completing()) {
      choose(selectedIndex());
      return;
    }
    if (voice.listening()) {
      voice.finish();
      return;
    }
    if (sendable() && !command.busy() && !disabled()) {
      void send();
    }
  };
  const placeholder = () => {
    if (props.archived) return t("conversation.archivedPlaceholder");
    if (!props.hostRunning) return t("conversation.hostOffline");
    const to = target();
    if (to !== null) return t("conversation.messageThread", { thread: to.name });
    return t("composer.placeholder", { bot: props.bot.name });
  };
  const keys = () => ({ send: shortcutLabel("enter"), newline: shortcutLabel("shift+enter"), stop: shortcutLabel("escape") });
  const fieldHint = () => {
    if (completing()) {
      return completion()?.kind === "skill"
        ? t("composer.skills.hint", { up: shortcutLabel("up"), down: shortcutLabel("down"), choose: shortcutLabel("enter") })
        : t("conversation.mention.hint", { up: shortcutLabel("up"), down: shortcutLabel("down"), choose: shortcutLabel("enter") });
    }
    return running() ? t("conversation.composerHintRunning", keys()) : t("conversation.composerHint", keys());
  };
  const sendable = () => text() !== "" || skill() !== null;
  return (
    <View class="gap-1.5">
      <If when={offered().length > 0}>
        <View testID="conv-suggestions" role="list" accessibilityLabel={t("composer.suggestions")} class="items-start gap-1.5 pb-1.5">
          <Each of={offered()} key={(message) => message}>
            {(message, index) => (
              <Button
                testID={`conv-suggestion-${index()}`}
                variant="outline"
                size="sm"
                class="h-auto max-w-full justify-start whitespace-normal rounded-xl py-1.5 text-left"
                accessibilityHint={t("composer.suggestionHint")}
                disabled={command.busy()}
                onPress={() => void sendSuggestion(message())}
              >
                <Text class="min-w-0 shrink text-sm text-foreground">{message()}</Text>
                <Icon name="arrow-up" class="text-muted-foreground" />
              </Button>
            )}
          </Each>
        </View>
      </If>
      <If when={focused() && (completing() || slashing() || mentioning())}>
        <View
          testID={completion()?.kind === "skill" ? "conv-skill-list" : "conv-mention-list"}
          role="list"
          accessibilityLabel={completion()?.kind === "skill" ? t("composer.skills.list") : t("conversation.mention.list")}
          accessibilityLiveRegion="polite"
          class="gap-0.5 self-start w-full max-w-md rounded-2xl border border-border bg-popover p-1.5 shadow-md"
        >
          <Text class="px-2.5 pt-1 pb-1 text-xs text-muted-foreground">
            {completion()?.kind === "skill" ? t("composer.skills.title") : t("composer.threads.title")}
          </Text>
          <Each of={matches() as readonly (MentionTarget | SkillOption)[]} key={(row) => ("threadId" in row ? row.threadId : row.id)}>
            {(row, index) => {
              const thread = () => ("threadId" in row() ? (row() as MentionTarget) : null);
              const skill = () => ("threadId" in row() ? null : (row() as SkillOption));
              return (
                <View
                  testID={thread() !== null ? `conv-mention-${thread()!.threadId}` : `conv-skill-${skill()!.id}`}
                  role="button"
                  accessible
                  focusable
                  accessibilityLabel={thread() !== null
                    ? t("conversation.mention.option", { thread: thread()!.name })
                    : t("composer.skills.option", { skill: skill()!.name })}
                  accessibilityState={{ selected: index() === selectedIndex() }}
                  onPress={() => choose(index())}
                  class={cn("min-h-9 flex-row items-center gap-2.5 rounded-lg px-2.5 py-1.5 hover:bg-accent", index() === selectedIndex() && "bg-accent")}
                >
                  <Icon name={thread() !== null ? "message-square" : "sparkles"} class="text-muted-foreground" />
                  <Text class="text-sm text-popover-foreground">{thread()?.name ?? skill()!.name}</Text>
                  <If when={skill()}>
                    {(picked) => <Text class="min-w-0 flex-1 text-sm text-muted-foreground line-clamp-1">{picked().description}</Text>}
                  </If>
                </View>
              );
            }}
          </Each>
          <If when={completion()?.kind === "thread" && matches().length === 0}>
            <Text testID="conv-mention-empty" class="px-2.5 py-1.5 text-sm text-muted-foreground">
              {props.mentionTargets.length === 0 ? t("composer.threads.none") : t("composer.threads.noMatch")}
            </Text>
          </If>
          <If when={completion()?.kind === "skill" && matches().length === 0}>
            <Text testID="conv-skill-empty" class="px-2.5 py-1.5 text-sm text-muted-foreground">
              {skills() === undefined ? t("composer.skills.loading") : t("composer.skills.none")}
            </Text>
          </If>
          <If when={completion()?.kind === "skill"}>
            <View class="flex-row border-t border-border mt-1 px-2.5 pt-2 pb-1">
              <Button testID="conv-skill-library" variant="link" size="xs" onPress={() => openSettings("skills")}>
                {t("composer.skills.more")}
              </Button>
            </View>
          </If>
        </View>
      </If>
      <If when={reply()}>
        {(quoted) => (
          <View testID="conv-composer-reply" class="mx-2 flex-row items-center gap-2 rounded-lg border-l-2 border-primary bg-muted px-3 py-1.5">
            <Icon name="reply" class="text-muted-foreground" />
            <View class="min-w-0 flex-1">
              <Text class="text-xs font-medium text-foreground">{t("message.replyingTo")}</Text>
              <Text class="text-xs text-muted-foreground line-clamp-1">{quoteSnippet(quoted().text)}</Text>
            </View>
            <Button
              variant="ghost"
              testID="conv-composer-reply-clear"
              size="icon-sm"
              accessibilityLabel={t("message.replyClear")}
              onPress={() => {
                clearReply(quoted());
                field?.focus();
              }}
            >
              <Icon name="x" />
            </Button>
          </View>
        )}
      </If>
      <View
        testID="conv-composer"
        class={cn("min-w-0 rounded-3xl border border-border bg-card pb-2 shadow-sm", disabled() && "opacity-60")}
      >
        {/* What @ and / chose are pills inside the field (owner 2026-12-08: a pill is a chosen option). */}
        <If when={target() !== null || skill() !== null}>
          <View class="flex-row flex-wrap gap-1.5 px-3 pt-3">
            <If when={target()}>
              {(to) => (
                <ComposerPill
                  testID="conv-composer-target"
                  icon="message-square"
                  label={to().name}
                  clearLabel={t("conversation.mention.clear", { thread: to().name })}
                  onClear={() => {
                    setDraftTarget(null);
                    field?.focus();
                  }}
                />
              )}
            </If>
            <If when={skill()}>
              {(picked) => (
                <ComposerPill
                  testID="conv-composer-skill"
                  icon="sparkles"
                  label={picked().name}
                  clearLabel={t("composer.skills.clear", { skill: picked().name })}
                  onClear={() => {
                    setDraftSkill(null);
                    field?.focus();
                  }}
                />
              )}
            </If>
          </View>
        </If>
        <View class="flex-row items-start">
          <InputGroupTextarea
            testID="conv-composer-input"
            ref={(node) => {
              field = node;
            }}
            class="flex-1 px-4 pt-3.5 text-base"
            accessibilityLabel={target() === null ? t("conversation.message") : t("conversation.messageThread", { thread: target()!.name })}
            accessibilityHint={fieldHint()}
            placeholder={placeholder()}
            value={text()}
            disabled={disabled()}
            submitBehavior="submit"
            onChange={(e) => {
              // Typing during a session ends it; the field keeps what it shows.
              voice.release();
              draftRevision += 1;
              text.set(e.value);
              wantSkillsFor(e.value);
              if (e.value !== "") {
                sentTo.set(null);
                notice.set(null);
              }
            }}
            onSubmit={trySend}
            onKeyPress={(e) => {
              // Backspace in an empty field takes the last pill away, as it would a character before the caret.
              if (e.key !== "Backspace" || text() !== "") return;
              if (skill() !== null) setDraftSkill(null);
              else if (target() !== null) setDraftTarget(null);
            }}
            onFocus={() => {
              focused.set(true);
              setComposerFocused(true, props.threadId);
            }}
            onBlur={() => {
              focused.set(false);
              setComposerFocused(false);
            }}
          />
        </View>
        <If when={voice.listening()}>
          <VoiceBar seconds={voice.seconds()} onCancel={() => voice.cancel()} onDone={() => voice.finish()} />
        </If>
        <If when={!voice.listening()}>
        <View class="flex-row items-center gap-1 px-2.5">
          <ComposerPlusMenu
            botId={props.botId}
            disabled={disabled()}
            skills={skills()}
            onOpen={() => skillsWanted.set(true)}
            onSkill={(picked) => {
              setDraftSkill(picked);
              field?.focus();
            }}
            onAdded={() => notice.set({ text: t("composer.plus.added"), error: false })}
            onError={(message) => notice.set({ text: message, error: true })}
          />
          <View class="flex-1" />
          <ComposerModelPicker botId={props.botId} botModel={props.bot.model} disabled={disabled()} />
          <If when={voice.available()}>
            <Tooltip content={t("composer.voice.start")}>
              <Button
                testID="conv-voice-start"
                variant="ghost"
                size="icon-sm"
                class="rounded-xl text-muted-foreground"
                accessibilityLabel={t("composer.voice.start")}
                accessibilityHint={t("composer.voice.startHint")}
                disabled={disabled()}
                onPress={() => {
                  voice.start();
                  field?.focus();
                }}
              >
                <Icon name="mic" />
              </Button>
            </Tooltip>
          </If>
          {/* One button whose role follows the Turn, so a keyboard focus on it stays across the swap. */}
          <Button
            testID="conv-send-stop"
            variant={running() || sendable() ? "default" : "secondary"}
            size="icon-sm"
            accessibilityLabel={running() ? t("conversation.stop") : t("conversation.send")}
            accessibilityHint={running() ? keys().stop : keys().send}
            loading={running() ? stopping() : command.busy()}
            disabled={running() ? !props.hostRunning || headerCommand().running !== null : disabled() || !sendable()}
            onPress={() => (running() ? void stopSelectedTurn(props.threadId) : trySend())}
            class="rounded-xl ml-1"
          >
            <Icon name={running() ? "square" : "arrow-up"} />
          </Button>
        </View>
        </If>
      </View>
      <If when={voice.problem()}>
        {(problem) => <VoiceProblemNotice problem={problem()} onDismiss={() => voice.dismissProblem()} />}
      </If>
      <If when={command.error()}>
        <View role="alert" testID="conv-composer-error" class="px-4">
          <Text class="text-xs text-destructive">{command.error()}</Text>
        </View>
      </If>
      <If when={notice()}>
        {(current) => (
          <View testID="conv-composer-notice" role={current().error ? "alert" : undefined} accessibilityLiveRegion="polite" class="px-4">
            <Text class={current().error ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{current().text}</Text>
          </View>
        )}
      </If>
      <View accessibilityLiveRegion="polite">
        <If when={sentTo()}>
          {(to) => (
            <View testID="conv-composer-sent" class="flex-row items-center gap-1 px-4">
              <Text class="text-xs text-muted-foreground">{t("conversation.mention.sent", { thread: to().name })}</Text>
              <Button
                testID="conv-composer-sent-open"
                variant="link"
                size="sm"
                onPress={() => openThread(props.botId, to().threadId)}
              >
                {t("threads.open")}
              </Button>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}

/** A chosen option inside the field: its icon, its name and ✕ to drop it. */
function ComposerPill(props: { testID: string; icon: IconName; label: string; clearLabel: string; onClear: () => void }) {
  return (
    <View testID={props.testID} class="flex-row items-center gap-1.5 rounded-full border border-border bg-background py-1 pl-3 pr-1">
      <Icon name={props.icon} class="text-muted-foreground" />
      <Text class="text-sm text-foreground line-clamp-1">{props.label}</Text>
      <Button variant="ghost" testID={`${props.testID}-clear`} size="icon-xs" class="rounded-full" accessibilityLabel={props.clearLabel} onPress={props.onClear}>
        <Icon name="x" />
      </Button>
    </View>
  );
}

/** `m:ss` of a listening session. */
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** The row under the field while the computer listens: a pulsing dot, 正在听 and the time, then Cancel and Done. */
function VoiceBar(props: { seconds: number; onCancel: () => void; onDone: () => void }) {
  return (
    <View testID="conv-voice-bar" class="h-8 flex-row items-center gap-2 pl-4 pr-2.5" accessibilityLiveRegion="polite">
      <View accessibilityElementsHidden class={cn("size-2 rounded-full bg-destructive", reduceMotion() ? "" : "animate-pulse")} />
      <Text class="text-sm text-foreground">{t("composer.voice.listening")}</Text>
      <Text accessibilityElementsHidden class="text-sm text-muted-foreground">{clock(props.seconds)}</Text>
      <View class="flex-1" />
      <Button testID="conv-voice-cancel" variant="outline" size="sm" onPress={props.onCancel}>
        <Icon name="x" />
        {t("composer.voice.cancel")}
      </Button>
      <Button testID="conv-voice-done" size="sm" onPress={props.onDone}>
        <Icon name="check" />
        {t("composer.voice.done")}
      </Button>
    </View>
  );
}

/** Why voice input did not work, in a sentence, with the settings page to open when a permission is off. */
function VoiceProblemNotice(props: { problem: VoiceProblem; onDismiss: () => void }) {
  const desktop = voiceSettingsSystem();
  const sentence = () =>
    props.problem === "permission" ? t(`composer.voice.problem.permission.${desktop}`) : t(`composer.voice.problem.${props.problem}`);
  return (
    <Alert testID="conv-voice-problem" variant="warning" live class="mx-2 items-center py-2.5">
      <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1">
        <View class="min-w-0 flex-1">
          <AlertDescription>{sentence()}</AlertDescription>
        </View>
        <If when={props.problem === "permission"}>
          <Button testID="conv-voice-settings" variant="link" size="sm" onPress={() => void openVoiceSettings()}>
            {t(`composer.voice.openSettings.${desktop}`)}
          </Button>
        </If>
        <Button
          testID="conv-voice-dismiss"
          variant="ghost"
          size="icon-xs"
          accessibilityLabel={t("composer.voice.dismiss")}
          onPress={props.onDismiss}
        >
          <Icon name="x" />
        </Button>
      </View>
    </Alert>
  );
}
