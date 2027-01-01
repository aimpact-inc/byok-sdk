## Move the device and Host to Brain and wire v10

Upgrade both endpoints together. A v9 device cannot use a v10 Host and a v10 device cannot use a v9 Host. End active work, drain both outboxes, stop the services and take an offline backup. Keep the old installation and stores together for rollback. Do not replay old frames or rewrite signed messages.

Replace the SDK execution-engine package with `@byok-sdk/brain`. Rename the SDK type `Runtime` to `Brain`, including derived type and factory names. For example, use `fakeBrain`, `BrainId`, `brainUnavailable`, `brainLaunchMs`, `ruledBrain` and `brain_exited`. The CLI lists engines with `byok-agent brains`. Check the new public declarations for the full list. Do not rename external OAR fields, engine IDs, account IDs, user data or task IDs.

Provision an empty Host database using the v10 schema. PostgreSQL checks epoch 10, generation 1. Preserve the old database for historical reads. Pair devices again. Start with a clean queue and regenerate input preparations. Sealed content remains version 2.

For each retained local file use `node scripts/migrations/brain-v10.mjs KIND ORIGINAL NEW` from the source checkout. Validate the new file before moving it into place with the daemon stopped. The tool refuses to overwrite a file. Run it only on the following formats.

| KIND | ORIGINAL |
| --- | --- |
| config | JSON daemon configuration |
| accounts | accounts/accounts.json |
| versions | runtime-versions.json |
| ledger | Each individual .jsonl evidence file under an Agent home's .byok/runtime-sessions directory |

Keep the account directories and OS credential store intact. Only move session evidence with the corresponding Agent home and identity. Do not copy a pairing credential between devices. Verify a fresh task and its reply before resuming work.
