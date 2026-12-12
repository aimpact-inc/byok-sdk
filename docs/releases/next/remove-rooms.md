## Remove SDK group-chat execution and local team relay

**Before upgrading.** Stop the old Hosts and keep their stores and switch
exports for rollback. Complete any in-progress L/H switch before replacing
either Host. Upgrade the daemons and Hosts together.

**During upgrade.** Start a new K8 ledger (format 11), a fresh PostgreSQL
schema for the hosted example (store version 10), and a new desktop Host
store (schema 16, delivered in the desktop PR). The release has no data
migration. Generate new switch exports at version 6.

Use outcome contract `bot-turn-outcome.v4` without `speech`, `room_call`,
`create_room`, or `update_room`. Remove the corresponding Host APIs, options,
snapshots and group message routing. Remove local `byok-agent team` commands
and Team MCP grants from runtime configuration.

**After upgrading.** Verify that owner-authority Main Bot `main` Turns offer
`team_note`. Verified inbound IM group messages should
produce a `group_unsupported` audit record without creating a Turn.
