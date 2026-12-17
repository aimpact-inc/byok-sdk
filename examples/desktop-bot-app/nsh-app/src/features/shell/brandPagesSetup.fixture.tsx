import { View } from "nsh";
import { addTranslations } from "nsh/i18n";
import brandUi from "../../../brand/ui.ts";
import { showPrepared } from "../../store.ts";
import { Button, Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "../../ui/index.ts";

/**
 * Test helper (#3290, #3291): imported before `App.tsx` so `BrandPages.tsx` validates and lists a configured
 * `brand/ui.ts` `pages` entry. A Run button opens Bot `a`'s main with a prepared message, the renderer path of
 * `thread.prepared`; `fixture-run-again` also sends a second one once that composer is open, as a push arriving while
 * the owner already has text there.
 */
addTranslations({ en: { "fixture.skills": "Skills" }, "zh-Hans": { "fixture.skills": "选股规则" }, "zh-Hant": { "fixture.skills": "選股規則" } });

const RULES = [
  { id: "momentum", name: "Momentum leaders", detail: "Last run 09:30 · 12 matches" },
  { id: "value", name: "Deep value", detail: "Last run yesterday · 4 matches" },
] as const;

Object.assign(brandUi, {
  pages: [{
    id: "skills",
    label: "fixture.skills",
    icon: "list-checks",
    render: () => (
      <View testID="fixture-skills" class="gap-2">
        <Each of={RULES} key={(rule) => rule.id}>
          {(rule) => (
          <Item class="border border-border rounded-lg" testID={`fixture-rule-${rule().id}`}>
            <ItemContent>
              <ItemTitle>{rule().name}</ItemTitle>
              <ItemDescription>{rule().detail}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button
                size="sm"
                testID={`fixture-run-${rule().id}`}
                onPress={() => showPrepared({ event: "thread.prepared", botId: "a", threadId: "main:a", text: `Run ${rule().name}`, sent: false })}
              >
                Run
              </Button>
            </ItemActions>
          </Item>
          )}
        </Each>
        <Button
          variant="outline"
          testID="fixture-run-again"
          onPress={() => {
            showPrepared({ event: "thread.prepared", botId: "a", threadId: "main:a", text: "Run Deep value", sent: false });
            setTimeout(() => showPrepared({ event: "thread.prepared", botId: "a", threadId: "main:a", text: "Run Momentum leaders", sent: false }), 300);
          }}
        >
          Run both
        </Button>
      </View>
    ),
  }],
});
