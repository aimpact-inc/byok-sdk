import { Text, View } from "nsh";
import type { ThreadStatus, ThreadSummary } from "../../../../src/host/threads/project.ts";
import { openThread } from "../../store.ts";
import { statusText, threadLabel, threadName } from "./copy.ts";
import { ProgressCount, StatusGlyph } from "./StatusGlyph.tsx";
import { EvidenceMark } from "./Evidence.tsx";
import { cn, focusRing, motion } from "../../ui/index.ts";

/** The statuses a reference names in words after its glyph; working shows its todo progress instead, waiting and idle nothing. */
const SAID: ReadonlySet<ThreadStatus> = new Set(["needs_you", "ready_for_review", "resolved"]);

/**
 * The tasks one Turn handed out, as light references under the Bot's reply (DESIGN.md §30, owner 2026-12-12, Claude
 * Projects style): one line each, hung from the reply by a hairline elbow, with the task's title, its status glyph
 * (turning while it works) and, while it needs the owner or is done, the status in words. A press opens the task.
 * Statuses change in place.
 */
export function ThreadRefs(props: { threads: readonly ThreadSummary[]; testID: string }) {
  return (
    <View testID={props.testID} class="pl-5">
      <Each of={props.threads} key={(thread) => thread.id}>
        {(thread, index) => (
          <ThreadRef
            thread={thread()}
            testID={`${props.testID}-${index()}`}
            last={index() === props.threads.length - 1}
          />
        )}
      </Each>
    </View>
  );
}

function ThreadRef(props: { thread: ThreadSummary; testID: string; last: boolean }) {
  const status = () => props.thread.status;
  return (
    <View class="flex-row">
      {/* The elbow: a stem down past every reference but the last, which ends in a rounded corner. */}
      <View class={cn("w-3.5 self-stretch border-border", !props.last && "border-l")}>
        <View class={cn("h-4 border-b border-border", props.last && "border-l rounded-bl-lg")} />
      </View>
      <View
        testID={props.testID}
        accessible
        role="button"
        focusable
        accessibilityLabel={threadLabel(props.thread, false)}
        onPress={() => openThread(props.thread.botId, props.thread.id)}
        class={cn("ml-1 h-8 min-w-0 shrink flex-row items-center gap-2 rounded-md px-2 hover:bg-accent active:opacity-80", motion.color, focusRing)}
      >
        <Text class="min-w-0 shrink text-sm text-foreground truncate">{threadName(props.thread)}</Text>
        <StatusGlyph status={status()} testID={`${props.testID}-working`} />
        <If when={SAID.has(status())}>
          <Text class={cn("shrink-0 text-xs", status() === "needs_you" ? "text-status-attention" : "text-status-review")}>{statusText(status())}</Text>
        </If>
        <ProgressCount progress={props.thread.progress} testID={`${props.testID}-progress`} />
        <If when={props.thread.evidence?.length}>
          {(count) => <EvidenceMark count={count()} testID={`${props.testID}-evidence`} />}
        </If>
      </View>
    </View>
  );
}
