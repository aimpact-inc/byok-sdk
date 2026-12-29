/**
 * `@byok-sdk/wire/sealed-payload` — sealed payload (#654): sealed contents,
 * scope keys and key packages, and member chain entries. The browser, the
 * device and the hosted Host run this same WebCrypto code.
 *
 * It is a subpath, not part of the package root, so the root bundle and every
 * closure that imports the root do not grow. Only a consumer that seals or
 * opens content imports it.
 */
export { Opener, SealedContentHeaderV2Schema, Sealer } from './sealed-content.js';
// Types only: a caller gets these from `Sealer.seal` and `Opener.verify` and cannot construct one.
export type {
  OpenerParts,
  PendingUpload,
  SealedBinding,
  SealedCategory,
  SealedContent,
  SealedContentHeaderV2,
  SealedContentOpenFailure,
  SealerParts,
  Verified,
} from './sealed-content.js';
export { ScopeKey, openScopeKeyPackage } from './scope-key.js';
export type {
  KemRecipient,
  MemberSigner,
  ScopeEpoch,
  ScopeKeyPackage,
  ScopeKeyPackageOpenResult,
} from './scope-key.js';
export { deriveMemberId } from './member-chain.js';
export type { MemberChainEntryV1, MemberId } from './member-chain.js';
export { parseMemberBundle } from './member-bundle.js';
export type { MemberBundle } from './member-bundle.js';
export {
  MemberKeys,
  beginMemberKemRotation,
  finishMemberKemRotation,
  generateMemberKeyRecord,
  openMemberKeyRecord,
} from './member-key-record.js';
export type { MemberKemKey, MemberKeyBinding, MemberKeyParts, MemberKeyStore } from './member-key-record.js';
export {
  memberApprovalCode,
} from './member-fingerprint.js';

export { PairingVerification } from './pairing-verification.js';

export { MemberChain } from './member-chain-walk.js';
export type { MemberChainHead, MemberChange, ScopePolicy } from './member-chain-walk.js';
