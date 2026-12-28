/** Example-private browser member. Private CryptoKeys and pairing secrets live only in this tab. */
import { type WebCryptoKey, generateEcdhP256KeyPair, generateEcdsaP256KeyPair } from '@byok-sdk/wire/crypto';
import {
  type MemberChainEntryV1,
  type MemberChange,
  type MemberKeyBundleV1,
  type MemberSigner,
  MemberChain,
  ScopeKey,
  PairingVerification,
  SealedContentHeaderV2Schema,
  createMemberKeyBundle,
  memberApprovalCode,
  openScopeKeyPackage,
  openSealedContent,
  parseMemberKeyBundle,
  sealContent,
} from '@byok-sdk/wire/sealed-payload';
import type { ByokCloud } from '@byok-sdk/host';

type Tenant = Parameters<ByokCloud['readMemberChain']>[0];
type MemberCloud = Pick<ByokCloud, 'readMemberChain' | 'appendMemberChainEntries' | 'createPairingCode'
  | 'readMemberKeyRegistration' | 'relayClientPairingMac' | 'putScopeKeyPackages' | 'readScopeKeyPackages'
  | 'readTaskOffer' | 'readDeviceTerminal' | 'submitSealedAgentExecution'>;
export type BrowserTaskTemplate = Pick<Parameters<ByokCloud['submitSealedAgentExecution']>[1], 'deviceId'> & {
  payload: Omit<Parameters<ByokCloud['submitSealedAgentExecution']>[1]['payload'], 'sealed' | 'sealing'>;
};
export type MemberTransport = MemberCloud & { ciphertext(tenant: Tenant, taskId: string): Promise<Uint8Array> };
type PublicJwk = MemberKeyBundleV1['signingPublicJwk'];
export class MemberFailure extends Error {
  constructor(reason: string, readonly scopeKey?: 'absent') { super(reason); }
}
function refuse(reason: string): never { throw new MemberFailure(reason); }
type CryptoKey = WebCryptoKey;
export const sha256 = async (bytes: Uint8Array): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), b => b.toString(16).padStart(2, '0')).join('');

export function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
export function memberTransport(bearer: string, request: typeof fetch = fetch): MemberTransport {
  const call = async (method: string, args: unknown[]) => {
    const response = await request('/probe/call', { method: 'POST', redirect: 'error', credentials: 'omit',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ method, args }) });
    if (!response.ok) refuse(`host_http_${response.status}`);
    // Readback can include BigInt metadata; the example-private RPC encodes it with this tag.
    return (JSON.parse(await response.text(), (_key, item) => item && typeof item === 'object' && '$canaryBigint' in item
      ? BigInt(item.$canaryBigint) : item) as { value: unknown }).value;
  };
  return {
    ...Object.fromEntries(['readMemberChain', 'appendMemberChainEntries', 'createPairingCode', 'readMemberKeyRegistration',
      'relayClientPairingMac', 'putScopeKeyPackages', 'readScopeKeyPackages', 'readTaskOffer', 'readDeviceTerminal', 'submitSealedAgentExecution']
      .map(method => [method, (...args: unknown[]) => call(method, args)])) as MemberCloud,
    async ciphertext(tenant, taskId) {
      const response = await request('/member/ciphertext', { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ tenant, taskId }) });
      if (!response.ok) refuse(`ciphertext_http_${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

export class BrowserMember {
  readonly #verification = PairingVerification.generate();
  #chain: MemberChain;
  #pending: MemberKeyBundleV1 | undefined;
  #pinnedGenesis: string | undefined;
  private constructor(readonly tenant: Tenant, readonly member: MemberKeyBundleV1,
    readonly signing: { publicJwk: PublicJwk; privateKey: CryptoKey }, readonly kem: { publicJwk: PublicJwk; privateKey: CryptoKey },
    private readonly host: MemberTransport) {
    this.#chain = MemberChain.empty(tenant);
  }
  static async create(tenant: string, host: MemberTransport): Promise<BrowserMember> {
    const signing = await generateEcdsaP256KeyPair();
    const kem = await generateEcdhP256KeyPair();
    const member = await createMemberKeyBundle({ signingPublicJwk: signing.publicJwk, signingPrivateKey: signing.privateKey,
      kemPublicJwk: kem.publicJwk, kemEpoch: 1 });
    return new BrowserMember(tenant as Tenant, member, signing, kem, host);
  }
  get chainLength(): number { return this.#chain.head?.seq ?? 0; }
  async start(productId: string): Promise<string> {
    if ((await this.host.readMemberChain(this.tenant)).entries.length) refuse('fresh_tenant_required');
    this.#pinnedGenesis = this.member.memberId;
    await this.#append({ op: 'add', member: this.member });
    const pairing = await this.host.createPairingCode(this.tenant, { productId });
    return this.#verification.toInput(pairing.code);
  }
  async verifyDevice(deviceId: string): Promise<string> {
    this.#pending = undefined;
    const registration = await this.host.readMemberKeyRegistration(this.tenant, deviceId);
    const device = await parseMemberKeyBundle(registration?.member);
    if (!device || !(await this.#verification.verifyDeviceMac({ tenantId: this.tenant, deviceId, member: device }, registration?.deviceMac))) {
      refuse('device_pairing_mac_invalid');
    }
    this.#pending = device;
    return memberApprovalCode(this.tenant, this.member.signingPublicJwk, device.signingPublicJwk);
  }
  /** Called only after the owner compares all 50 digits on both screens. */
  async confirmDevice(): Promise<void> {
    const device = this.#pending ?? refuse('compare_code_first');
    if (device.deviceId === undefined) refuse('device_bundle_required');
    await this.refresh();
    await this.#append({ op: 'add', member: device });
    const chainHead = this.#chain.head!;
    await this.host.relayClientPairingMac(this.tenant, device.deviceId!, { member: this.member, chainHead,
      mac: await this.#verification.clientMac({ member: this.member, chainHead }) });
    this.#pending = undefined;
    this.#verification.wipe();
  }
  /** An existing tab approves another browser's public bundle after a two-screen comparison. */
  async compareBrowser(bundle: unknown): Promise<string> {
    this.#pending = undefined;
    const member = await parseMemberKeyBundle(bundle);
    if (!member || member.deviceId !== undefined) refuse('browser_bundle_invalid');
    this.#pending = member;
    return memberApprovalCode(this.tenant, this.member.signingPublicJwk, member.signingPublicJwk);
  }
  async confirmBrowser(): Promise<void> {
    const member = this.#pending ?? refuse('compare_code_first');
    if (member.deviceId !== undefined) refuse('browser_bundle_invalid');
    await this.refresh();
    await this.#append({ op: 'add', member });
    this.#pending = undefined;
  }
  /** New tabs pin an approver's public bundle only after comparing the displayed code on both screens. */
  async join(approver: unknown): Promise<void> {
    const pinned = await parseMemberKeyBundle(approver);
    if (!pinned || pinned.deviceId !== undefined || this.#pending?.memberId !== pinned.memberId) refuse('compare_approver_first');
    const entries = await this.#entries();
    const result = await MemberChain.fromAnchor({ tenantId: this.tenant, entries, self: this.member,
      approverSigningPublicJwk: pinned.signingPublicJwk });
    if (!result.ok) refuse(result.reason);
    this.#pinnedGenesis = entries[0]!.signer;
    this.#chain = result.chain;
  }
  async #entries(): Promise<MemberChainEntryV1[]> {
    const entries: MemberChainEntryV1[] = [];
    for (;;) {
      const page = await this.host.readMemberChain(this.tenant, { afterSeq: entries.at(-1)?.seq ?? 0, limit: 100 });
      if (!page.entries.length) return entries;
      entries.push(...page.entries as MemberChainEntryV1[]);
    }
  }
  async refresh(): Promise<MemberChain> {
    const entries = await this.#entries();
    if (!this.#pinnedGenesis || entries[0]?.signer !== this.#pinnedGenesis) refuse('chain_anchor_invalid');
    const result = await MemberChain.empty(this.tenant).apply(entries);
    if (!result.ok) refuse(result.reason);
    const { head } = this.#chain;
    if (head && result.chain.hashAt(head.seq) !== head.hash) refuse('chain_rollback');
    this.#chain = result.chain;
    return this.#chain;
  }
  /** Reissue a fresh scope epoch to all currently active members, including other approved browser tabs. */
  async scope(scopeId: string, epoch: number): Promise<void> {
    const chain = await this.refresh();
    if (!chain.member(this.member.memberId)) refuse('member_revoked');
    const members = chain.members().map(({ memberId }) => memberId);
    await this.#append({ op: 'scope-policy', scopeId, categories: ['task-input', 'task-output'], members });
    const key = ScopeKey.generate();
    try {
      const packages = await Promise.all(this.#chain.recipients(scopeId).map(recipient =>
        key.wrap({ tenantId: this.tenant, scopeId, epoch }, recipient, this.#signer)));
      await this.host.putScopeKeyPackages(this.tenant, { packages });
    } finally { key.wipe(); }
  }
  async revoke(memberId: string): Promise<void> {
    await this.refresh();
    await this.#append({ op: 'remove', memberId });
  }
  get #signer(): MemberSigner { return { signingPublicJwk: this.signing.publicJwk, signingPrivateKey: this.signing.privateKey }; }
  async #append(change: MemberChange): Promise<void> {
    const result = await this.#chain.append(change, this.#signer);
    if (!result.ok) refuse(result.reason);
    await this.host.appendMemberChainEntries(this.tenant, { entries: [result.entry] });
    this.#chain = result.chain;
  }
  /** Generate the canary privately, seal C1, and return only the task id and expected canary hash. */
  async submit(template: BrowserTaskTemplate, scopeId: string, epoch: number): Promise<{ taskId: string; sha256: string }> {
    const chain = await this.refresh();
    if (!chain.member(this.member.memberId)) refuse('member_revoked');
    const policy = chain.scope(scopeId);
    const device = chain.members().find(member => member.deviceId === template.deviceId);
    if (!device || !policy?.members.includes(device.memberId) || !policy.members.includes(this.member.memberId)) refuse('scope_not_authorized');
    const key = await this.#scopeKey(chain, scopeId, epoch);
    const taskId = crypto.randomUUID();
    const canary = `byok654browser${Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
    try {
      const sealing = { scopeId, epoch, categories: ['task-input', 'task-output'] as const };
      const { header, ciphertext } = await sealContent({ scopeKey: key, scope: { id: scopeId, epoch }, chainHead: chain.head!,
        sender: this.#signer,
        category: 'task-input', binding: { tenantId: this.tenant, family: 'task.offer',
          direction: 'server-to-daemon', identity: { taskId }, deviceId: template.deviceId, agentRef: template.payload.agentRef,
          categories: sealing.categories, notAfter: null }, plaintext: { instruction: canary }, maxContentLength: 2 * 1024 * 1024 });
      await this.host.submitSealedAgentExecution(this.tenant, { deviceId: template.deviceId, taskId, payload: { ...template.payload,
        sealing: { ...sealing, categories: [...sealing.categories] }, sealed: { ...header, category: 'task-input',
          ciphertext: base64Url(ciphertext) } } });
      return { taskId, sha256: await sha256(new TextEncoder().encode(canary)) };
    } finally { key.wipe(); }
  }
  async #scopeKey(chain: MemberChain, scopeId: string, epoch: number, keyId?: string): Promise<ScopeKey> {
    const { packages } = await this.host.readScopeKeyPackages(this.tenant, { scopeId, epoch, recipient: this.member.memberId });
    const policy = chain.scope(scopeId);
    const pkg = packages.find(p => (keyId === undefined || p.keyId === keyId) && chain.member(p.sender) && policy?.members.includes(p.sender));
    if (!pkg) refuse('scope_key_missing');
    const opened = await openScopeKeyPackage({ package: pkg, expected: { tenantId: this.tenant, scopeId, epoch },
      recipient: { memberId: this.member.memberId, kemPublicJwk: this.kem.publicJwk, kemPrivateKey: this.kem.privateKey, kemEpoch: 1 },
      senderSigningPublicJwk: chain.member(pkg.sender)!.signingPublicJwk });
    if (!opened.ok) refuse(opened.reason);
    return opened.scopeKey;
  }
  /** Fetch C3 and its exact offer binding. Return only the hash of decrypted document.text, never plaintext. */
  async decrypt(taskId: string, expectedHash: string): Promise<{ result: 'PASS'; sha256: string; chainLength: number }> {
    if (!/^[0-9a-f]{64}$/u.test(expectedHash)) refuse('expected_hash_required');
    const chain = await this.refresh();
    const [offer, terminal] = await Promise.all([this.host.readTaskOffer(this.tenant, taskId), this.host.readDeviceTerminal(this.tenant, taskId)]);
    if (!offer || terminal?.envelope.type !== 'task.complete' || terminal.envelope.task_id !== taskId) refuse('sealed_terminal_required');
    const payload = offer.payload;
    if (!('sealing' in payload) || !payload.sealing || !payload.agentRef) refuse('sealed_offer_required');
    const wire = terminal.envelope.payload;
    if (!('sealed' in wire) || !wire.sealed) refuse('sealed_terminal_required');
    const { ciphertext, ciphertextRef, ...rawHeader } = wire.sealed;
    const header = SealedContentHeaderV2Schema.parse(rawHeader);
    if (header.category !== 'task-output' || header.scope.id !== payload.sealing.scopeId || header.scope.epoch !== payload.sealing.epoch) refuse('sealed_offer_scope_mismatch');
    if (!chain.member(this.member.memberId)) {
      const { packages } = await this.host.readScopeKeyPackages(this.tenant, {
        scopeId: header.scope.id, epoch: header.scope.epoch, recipient: this.member.memberId,
      });
      if (packages.length) refuse('member_revoked_scope_key_present');
      throw new MemberFailure('member_revoked', 'absent');
    }
    const policy = chain.scope(header.scope.id);
    if (!policy?.members.includes(this.member.memberId)
      || !policy.members.includes(header.sender) || !chain.member(header.sender)) refuse('scope_not_authorized');
    if ((await this.refresh()).hashAt(header.chainHead.seq) !== header.chainHead.hash) refuse('terminal_chain_head_invalid');
    let scopeKey: ScopeKey | undefined;
    try {
      const bytes = ciphertext === undefined ? await this.host.ciphertext(this.tenant, taskId)
        : Uint8Array.from(atob(ciphertext.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
      if (ciphertextRef && `sha256:${await sha256(bytes)}` !== ciphertextRef.contentHash) refuse('ciphertext_hash_invalid');
      const opened = await openSealedContent({ header, ciphertext: bytes,
        senderSigningPublicJwk: chain.member(header.sender)!.signingPublicJwk,
        scopeKey: async () => scopeKey = await this.#scopeKey(chain, header.scope.id, header.scope.epoch, header.scope.keyId),
        sealing: { scopeId: payload.sealing.scopeId, epoch: payload.sealing.epoch }, maxContentLength: 2 * 1024 * 1024,
        binding: { tenantId: this.tenant, family: 'task.complete', direction: 'daemon-to-server', identity: { taskId },
          deviceId: offer.deviceId, agentRef: payload.agentRef, categories: payload.sealing.categories, notAfter: null } });
      if (!opened.ok) refuse(opened.reason);
      const document = opened.plaintext.document;
      if (!document || typeof document !== 'object' || !('text' in document) || typeof document.text !== 'string') refuse('canary_document_required');
      const hash = await sha256(new TextEncoder().encode(document.text));
      if (hash !== expectedHash) refuse('canary_hash_mismatch');
      return { result: 'PASS', sha256: hash, chainLength: this.chainLength };
    } finally { scopeKey?.wipe(); }
  }
}
