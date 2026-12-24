import { mount, Scroll, signal, Text, View } from "nsh";
import type { SkillsLibraryView } from "../../../../src/host/settings/types.ts";
import { loadSkillsTranslations } from "./skillsLabels.ts";
import { SkillsPanel, type SkillsPanelProps } from "./SkillsPanel.tsx";
import { Button } from "../../ui/index.ts";

/** Test entry: each `show-<name>` button sets the props of one case, and `calls` lists the callbacks that ran. */
type Skill = SkillsLibraryView["skills"][number];
type Case = Partial<Pick<SkillsPanelProps, "library" | "running" | "failure" | "addDraft" | "removing">>;

const HASH = `sha256:${"a".repeat(64)}` as Extract<Skill, { status: "verified" }>["contentHash"];
const LONG = "long".repeat(32);

const verified = (id: string, source: Skill["source"]) =>
  ({ id, source, name: id, description: "", contentHash: HASH, status: "verified", usedByBots: [] }) as const;

const NOTES: Skill = verified("notes", { path: "/skills/notes" });
const REVIEW: Skill = {
  id: "review", source: { path: "/skills/review" }, status: "missing", code: "path_not_found", message: "no such folder",
  usedByBots: [{ id: "b1", name: "Writer" }, { id: "b2", name: "Editor" }],
};
/** `REVIEW` after the Host checked it again: same id and source, another broken state. */
const REVIEW_INVALID: Skill = { ...REVIEW, status: "invalid", code: "entry_missing", message: "no SKILL.md" };
const TABLES: Skill = {
  id: "tables", source: { path: "/skills/tables" }, status: "invalid", code: "frontmatter_invalid", message: "bad SKILL.md", usedByBots: [],
};
const LONG_SKILL: Skill = {
  id: LONG, source: { path: `/${LONG}` }, status: "invalid", code: "path_unsafe", message: `unsafe ${LONG}`, usedByBots: [],
};

const library = (...skills: readonly Skill[]): SkillsLibraryView => ({ revision: "r1", skills });
const FOLDERS = library(NOTES, REVIEW);

const CASES: Readonly<Record<string, Case>> = {
  loading: {},
  "first read failed": { failure: "The operation failed." },
  empty: { library: library() },
  folders: { library: FOLDERS },
  "unusable skill": { library: library(NOTES, TABLES) },
  adding: { library: FOLDERS, running: "add" },
  reloading: { library: FOLDERS, running: "reload" },
  locating: { library: FOLDERS, running: "locate" },
  "broken kinds": { library: library(NOTES, REVIEW_INVALID, TABLES) },
  error: { library: FOLDERS, failure: "The operation failed." },
  "in use": {
    library: FOLDERS,
    failure: { ok: false, code: "skill_in_use", message: "Host text", bots: [{ id: "b1", name: "Writer" }, { id: "b2", name: "Editor" }] },
  },
  conflict: { library: FOLDERS, failure: { ok: false, code: "skill_library_revision_conflict", message: "Host text" } },
  "failed check": { library: FOLDERS, failure: { ok: false, code: "entry_missing", message: "no SKILL.md" } },
  long: { library: library(LONG_SKILL), failure: { ok: false, code: "path_unsafe", message: LONG } },
  "add draft": { library: FOLDERS, addDraft: { path: "/skills/new", id: "new" } },
  "removing changed entry": { library: library(NOTES, REVIEW_INVALID), removing: REVIEW },
};

const AGENTS: SkillsPanelProps["agents"] = [
  { id: "claude", name: "Claude Code", takesBotSkills: false },
  { id: "other", name: "Other agent", takesBotSkills: true },
];

const shown = signal<Case>({});
const calls = signal<readonly string[]>([]);
const record = (call: string) => calls.update((all) => [...all, call]);

loadSkillsTranslations();

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row flex-wrap gap-1">
      <Each of={Object.keys(CASES)}>
        {(name) => (
          <Button testID={`show-${name()}`} size="sm" variant="ghost" onPress={() => shown.set(CASES[name()]!)}>
            {name()}
          </Button>
        )}
      </Each>
    </View>
    <Text>{`calls ${JSON.stringify(calls())}`}</Text>
    <Scroll class="flex-1">
      <SkillsPanel
        library={shown().library}
        running={shown().running ?? null}
        failure={shown().failure ?? null}
        agents={AGENTS}
        addDraft={shown().addDraft ?? null}
        removing={shown().removing ?? null}
        onAddFolder={() => record("add")}
        onAddIdChange={() => {}}
        onConfirmAdd={() => record("confirm add")}
        onCancelAdd={() => record("cancel add")}
        onReload={() => record("reload")}
        onRemove={(skill) => record(`remove ${skill.id}`)}
        onLocate={(skill) => record(`locate ${skill.id}`)}
        onConfirmRemove={() => record("confirm remove")}
        onCancelRemove={() => record("keep")}
      />
    </Scroll>
  </View>
));
