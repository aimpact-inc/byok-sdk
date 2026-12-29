## Desktop template: the data of a 0.57 user (`#3612`)

The first start of the new version takes over the data of a user of 0.57, once. A fork does one thing for it: set
`versionsOn057` in `brand.config.ts` to every version of its app (`nsh-app/nsh.json` `version`) that it released on the
SDK 0.57, or to `[]` when it released none. A user of a version that is missing in the list, and whose app was not
updated by its own updater, cannot go back to that version. See
[Shipping updates](../../../examples/desktop-bot-app/FORKING.md#5-shipping-updates).

A sentence for the release notes of the app:

> Your Bots come with you, with their memory, files, skills and tools, and so do your reports, pages, widgets, channels,
> connections, AI accounts and paired phones. The new version starts with empty chats and without your topics and
> routines, and every Bot asks again before it acts on its own. Nothing is deleted: if you want the previous version
> back, install it again, open it, and choose "Go back to how it was before the update". You then have your chats,
> topics and routines again, without what you did in the new version. Two things stay as the new version left them: what
> your Bots remember, and the instructions they work with. A Bot takes its old instructions again when you change them and
> save.
