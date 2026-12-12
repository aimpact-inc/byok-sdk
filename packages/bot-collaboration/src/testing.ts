// The `./testing` entry: the shared vectors a Host runs against its own store, the L test host,
// and the K4 test data they use. The caller supplies its test runner to the vectors.
export type { VectorTestApi, VectorMatchers } from './vector-test-api.js';
export { cardCallVectors, cardVectors, coalesceVectors, commitVectors, homeVectors, seedCollaboration,
  SYNC_OPTIONS, syncVectors, VECTOR_NOW, type CardCallSubject, type CardSubject, type CoalesceSubject, type VectorCardStart, type CommitSubject,
  type HomeCalls, type HomeSubject, type SeedTeam,
  type SyncIntentRecord, type SyncSubject } from './commit-vectors.test-support.js';
export { deliveryVectors, FINAL_BODY, replyToken, type DeliverySubject } from './delivery-vectors.test-support.js';
export { policy, template } from './k4-fixtures.test-support.js';
export { openLTestHost, ResultStubAdapter, ResultStubSession, type LTestHost } from './l-test-host.test-support.js';
export { RETENTION_NOW, retentionVectors, type RetentionSubject } from './retention-vectors.test-support.js';
export { routineVectors, type OccurrenceRow, type RoutineSubject } from './routine-vectors.test-support.js';
export { threadLifecycleVectors } from './thread-lifecycle-vectors.test-support.js';
