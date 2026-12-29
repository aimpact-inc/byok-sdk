## Approvals and live output of a task (`#3524`)

The Host no longer stores what an Agent does, nor a history of the approvals. This concerns a product that shows the steps of a task or a list of approvals.

- `readActivity`, `readApprovalTimeline`, `tasks.timeline`, `tasks.approvals`, `ActivityStore`, `ApprovalTimelineStore` with their Postgres stores, `todoProgress` and the types of a timeline are gone.
- **Host steps:**
  1. Show the output of a run with `app.watch`, in the process that received it, or take it from the `observer`. After a restart the steps are gone. The state, the result and the approval that waits are still there.
  2. A page that shows steps or a list of things to do makes them from this output.
  3. Read the approval that waits with `runs.approval`, and answer it with `runs.decideApproval` and its `approvalId`. When you need a history, write a row of your own when you decide.
  4. It works when a running task shows its output live, and an approval that waits is still there after a restart of the Host.

## The content type of a stored file (`#3524`)

The same bytes can be stored under two content types. So the reference of a file has the type, and the file itself has none.

- `ObjectManifestInput`, `ObjectManifestEntry`, `ObjectCommitInput`, `StorageFinalizeInput`, `BlobObservation` and `BlobContent` have no `contentType` any more. `ObjectReference` and `ObjectReferenceInput` have it.
- These types are not exported any more, except `BlobObservation` of `@byok-sdk/store`. When you need one, take it from a call of `CoreStores['objects']` or `CloudBlobStore`, for example `Parameters<CoreStores['objects']['commit']>[1]`.
- **Host steps:** This concerns a store of your own and a program that reads the tables. Read the type from the reference. The routes that carry the bytes of a file say `application/octet-stream`, so set the type yourself when you show the file.
