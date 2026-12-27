import { expect, test } from "nsh/test";
import { topicMentions, withMention } from "./mentions.ts";

const BOTS = [
  { id: "ann", name: "Ann" },
  { id: "ann-lee", name: "Ann Lee" },
  { id: "bo", name: "Bo" },
];

test("a post calls the Bots it names, and nobody without a mention (ADR-0080)", () => {
  expect(topicMentions("@Bo what do you think?", BOTS)).toEqual(["bo"]);
  expect(topicMentions("@ann lee and @Bo, compare", BOTS)).toEqual(["ann-lee", "bo"]);
  expect(topicMentions("@Ann, then @Annie", BOTS)).toEqual(["ann"]);
  expect(topicMentions("mail bo@example.com", BOTS)).toEqual([]);
  expect(topicMentions("@all please review", BOTS)).toEqual([]);
  expect(topicMentions("Just a note", BOTS)).toEqual([]);
});

test("a Bot chip appends its mention on a new word", () => {
  expect(withMention("", "Bo")).toBe("@Bo ");
  expect(withMention("Hi", "Bo")).toBe("Hi @Bo ");
  expect(withMention("Hi ", "Bo")).toBe("Hi @Bo ");
});
