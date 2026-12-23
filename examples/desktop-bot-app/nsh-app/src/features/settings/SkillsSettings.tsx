import { cleanup, resource, signal, View } from "nsh";
import type { ToolConnection } from "../../../../src/bridge/domains/tools.ts";
import type { SkillsMutationResult } from "../../../../src/host/settings/types.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import { addSkillFolder, boardView, locateSkill, pickFolder, readSkills, reloadSkills, removeSkill } from "../../store.ts";
import { AddToolDialog, type AddToolAddress } from "./AddToolDialog.tsx";
import { ImportFromAgents } from "./ImportFromAgents.tsx";
import { PluginsSection } from "./PluginsSection.tsx";
import { SkillsPanel, type Skill } from "./SkillsPanel.tsx";
import { ToolConnectionDialog, type ReviewTool } from "./ToolConnectionDialog.tsx";
import { ToolsCatalog } from "./ToolsCatalog.tsx";

type Refusal = Exclude<SkillsMutationResult, { readonly ok: true }>;

/**
 * The state of Settings > Skills. Mount it only while the Host runs. It reads the library when it mounts and after a
 * revision conflict, never on a Host hint, as the MCP registry does.
 */
export function SkillsSettings() {
  const review = signal<{ name: string; connection: ToolConnection } | null>(null);
  const onReview: ReviewTool = (name, connection) => review.set({ name, connection });
  const adding = signal<{ name: string; address: string } | null>(null);
  const onAddAddress: AddToolAddress = (name, address) => adding.set({ name, address });
  // A toolset changes both discovery views without changing the skill library revision.
  const toolRevision = signal(0);
  const library = resource(() => readSkills());
  const running = signal<"add" | "locate" | "reload" | "remove" | null>(null);
  const refusal = signal<Refusal | null>(null);
  // Kept as the error, not its text, so the text follows a language switch.
  const thrown = signal<{ readonly error: unknown } | null>(null);
  const addDraft = signal<{ readonly path: string; readonly id: string } | null>(null);
  // What the user saw when opening Remove. Confirm sends exactly this revision, so the Host refuses the remove when
  // anything changed since, also a broken entry's status or code under the same id and source (#2654).
  const removal = signal<{ readonly skill: Skill; readonly revision: string } | null>(null);
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });

  const failure = () => {
    const error = thrown();
    if (error !== null) return bridgeErrorText(error.error);
    return refusal() ?? (library.error() === undefined ? null : bridgeErrorText(library.error()));
  };

  const run = async (action: "add" | "locate" | "reload" | "remove", operation: () => Promise<void>) => {
    if (running() !== null) return;
    refusal.set(null);
    thrown.set(null);
    running.set(action);
    try {
      await operation();
    } catch (error) {
      if (mounted) thrown.set({ error });
    } finally {
      if (mounted) running.set(null);
    }
  };

  /** True when the Host made the change. */
  const apply = (result: SkillsMutationResult): boolean => {
    if (!mounted) return false;
    if (result.ok) {
      library.mutate(result.library);
      return true;
    }
    refusal.set(result);
    // Show the library as it is now. The action is not sent again with the new revision: the user decides on what
    // the list now shows.
    if (result.code === "skill_library_revision_conflict") library.refetch();
    return false;
  };

  const addFolder = () => void run("add", async () => {
    const picked = await pickFolder();
    if (mounted && picked !== null) addDraft.set({ path: picked.path, id: "" });
  });

  const confirmAdd = () => {
    const draft = addDraft();
    const current = library();
    if (draft === null || current === undefined) return;
    void run("add", async () => {
      if (apply(await addSkillFolder({ id: draft.id, path: draft.path, expectedRevision: current.revision }))) {
        addDraft.set(null);
      }
    });
  };

  // The revision the owner saw when pressing Locate, so a library that changed while the picker was open is refused.
  const locate = (skill: Skill) => {
    const current = library();
    if (current === undefined) return;
    void run("locate", async () => {
      const picked = await pickFolder();
      if (mounted && picked !== null) apply(await locateSkill({ id: skill.id, path: picked.path, expectedRevision: current.revision }));
    });
  };

  const openRemove = (skill: Skill) => {
    const current = library();
    if (current === undefined || running() !== null) return;
    removal.set({ skill, revision: current.revision });
  };

  const confirmRemove = () => {
    const bound = removal();
    if (bound === null) return;
    void run("remove", async () => {
      try {
        apply(await removeSkill({ id: bound.skill.id, expectedRevision: bound.revision }));
      } finally {
        if (mounted) removal.set(null);
      }
    });
  };

  return (
    <SkillsPanel
      discover={
        <View class="gap-6">
          <PluginsSection
            onChanged={() => {
              library.refetch();
              toolRevision.update((value) => value + 1);
            }}
          />
          <ImportFromAgents onImported={() => library.refetch()} onReview={onReview} onAddAddress={onAddAddress} toolRevision={toolRevision()} />
          <ToolsCatalog
            libraryRevision={library()?.revision} onAdded={() => library.refetch()} onReview={onReview} onAddAddress={onAddAddress}
            toolRevision={toolRevision()}
          />
          <If when={adding()}>
            {(selected) => (
              <AddToolDialog
                name={selected().name}
                address={selected().address}
                onClose={(refresh) => {
                  adding.set(null);
                  if (refresh) toolRevision.update((value) => value + 1);
                }}
              />
            )}
          </If>
          <If when={review()}>
            {(selected) => (
              <ToolConnectionDialog
                name={selected().name}
                connection={selected().connection}
                onClose={(refresh) => {
                  review.set(null);
                  if (refresh) toolRevision.update((value) => value + 1);
                }}
              />
            )}
          </If>
        </View>
      }
      library={library()}
      running={running()}
      failure={failure()}
      agents={(boardView()?.models ?? []).map((model) => ({ id: model.id, name: model.label, takesBotSkills: model.skills }))}
      addDraft={addDraft()}
      removing={removal()?.skill ?? null}
      onAddFolder={addFolder}
      onAddIdChange={(id) => addDraft.update((draft) => draft && { ...draft, id })}
      onConfirmAdd={confirmAdd}
      onCancelAdd={() => addDraft.set(null)}
      onReload={() => void run("reload", async () => {
        apply(await reloadSkills());
      })}
      onRemove={openRemove}
      onLocate={locate}
      onConfirmRemove={confirmRemove}
      onCancelRemove={() => removal.set(null)}
    />
  );
}
