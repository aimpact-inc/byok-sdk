## Desktop template: the data of a 0.57 user (`#3612`)

The first start of the new version takes over the data of a user of 0.57, once. A fork does one thing for it: set
`versionsOn057` in `brand.config.ts` to every version of its app (`nsh-app/nsh.json` `version`) that it released on the
SDK 0.57, or to `[]` when it released none. A user of a version that is missing in the list, and whose app was not
updated by its own updater, cannot go back to that version. See
[Shipping updates](../../../examples/desktop-bot-app/FORKING.md#5-shipping-updates).

What a user finds after the update:

- **It comes along:** Bots with their settings, tools, skills, files and memory; reports, pages, widgets and channels;
  connections, AI accounts, keys and paired phones; the settings of the AI services (what is off, their order, the model of
  each Bot and of its new threads); watches, also the paused ones; and what the
  user decided about each tool: allow, ask or never.
- **It stays behind:** chats, threads, topics, routines and their permissions, open cards and questions, the actions
  of a Bot that were always approved, and which reports were pinned beside a chat. The reports themselves come along.
- **It starts anew:** every Bot only suggests until the user lets it act alone. Agents ask before they use a tool until the
  user lets them work without asking, and an AI that cannot ask takes no work until then. Nobody tidies the memory of a Bot
  at night until the user switches it on. The update switches nothing on.

A watch goes on where it was. What it had found and no Bot had finished is told once more, in the main chat of the Bot.

After going back, 0.57 has its own watches and settings again, and hears what the Worker finds from then on. What a watch
found in the meantime was told in the new version only. If the user pressed "Update" for the watches there, 0.57 asks for
its own "Update" before its watches report again, and then writes back the ones that it knows. Until then it
also shows a watch that was removed in the new version, and does not show one that was made there. A hit that no Bot had
finished at the update can be told by both versions: 0.57 goes on with the turn that it had.

A sentence for the release notes of the app:

> Your Bots come with you, with their memory, files, skills and tools, and so do your reports, pages, widgets, channels,
> watches, connections, AI services and accounts, and paired phones. The new version starts with empty chats and without
> your topics and routines, and every Bot asks again before it acts on its own. Nothing is deleted: if you want the previous
> version back, install it again, open it, and choose "Go back to how it was before the update". You then have your chats,
> topics and routines again, without what you did in the new version. Two things stay as the new version left them: what
> your Bots remember, and the instructions they work with. A Bot takes its old instructions again when you change them and
> save.
