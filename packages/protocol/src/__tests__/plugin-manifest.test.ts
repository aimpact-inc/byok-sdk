import { afterAll, describe, expect, it } from 'vitest';
import {
  PLUGIN_MANIFEST_ERROR_CODES,
  PLUGIN_MANIFEST_JSON_SCHEMA,
  PLUGIN_MANIFEST_MAX_BYTES,
  PLUGIN_MANIFEST_MAX_ISSUES,
  PLUGIN_RESERVED_ID_PREFIXES,
  parsePluginManifest,
  type PluginManifestErrorCode,
  type PluginManifestIssue,
  type PluginTrustDomain,
} from '../plugin-manifest';
import { PLUGIN_MANIFEST_SCHEMA } from '../plugin-manifest-schema';
import { RESULT_SCHEMA_MAX_BYTES } from '../result-schema';
import contractRenewals from './fixtures/plugin-manifest/contract-renewals.json';
import equityPanel from './fixtures/plugin-manifest/equity-panel.json';
import equityResearch from './fixtures/plugin-manifest/equity-research.json';

/** Stage 1 codes (#3401): each must have a negative case below. */
const STAGE_ONE_CODES: readonly PluginManifestErrorCode[] = [
  'manifest_invalid_schema',
  'manifest_prototype_polluted',
  'manifest_namespace_reserved',
  'manifest_trust_domain_mismatch',
  'manifest_duplicate_local_id',
  'manifest_unresolved_reference',
  'manifest_invalid_derived_id',
  'manifest_invalid_tool_schema',
  'manifest_invalid_recovery',
];
const reported = new Set<PluginManifestErrorCode>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Draft = any;
const clone = (value: unknown): Draft => JSON.parse(JSON.stringify(value));
const research = (): Draft => clone(equityResearch);
const renewals = (): Draft => clone(contractRenewals);

function issuesOf(raw: unknown, trustDomain: PluginTrustDomain = 'official-index'): readonly PluginManifestIssue[] {
  const result = parsePluginManifest(raw, { trustDomain });
  expect(result.ok, 'expected the manifest to be refused').toBe(false);
  if (result.ok) return [];
  expect(result.issues.length).toBeGreaterThan(0);
  for (const issue of result.issues) reported.add(issue.code);
  return result.issues;
}

/** Asserts exactly this one issue (code and pointer). */
function refusedWith(raw: unknown, code: PluginManifestErrorCode, pointer: string, trustDomain?: PluginTrustDomain): PluginManifestIssue {
  const issues = issuesOf(raw, trustDomain);
  expect(issues.map(({ code: c, pointer: p }) => ({ code: c, pointer: p }))).toEqual([{ code, pointer }]);
  return issues[0]!;
}

function accepted(raw: unknown, trustDomain: PluginTrustDomain = 'official-index') {
  const result = parsePluginManifest(raw, { trustDomain });
  if (!result.ok) expect.fail(JSON.stringify(result.issues, null, 2));
  return result;
}

function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

afterAll(() => {
  expect([...STAGE_ONE_CODES].filter((code) => !reported.has(code))).toEqual([]);
});

describe('PLUGIN_MANIFEST_JSON_SCHEMA', () => {
  it('is the deep-frozen Draft 2020-12 schema module', () => {
    expect(PLUGIN_MANIFEST_JSON_SCHEMA).toBe(PLUGIN_MANIFEST_SCHEMA);
    expect(PLUGIN_MANIFEST_JSON_SCHEMA.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(isDeepFrozen(PLUGIN_MANIFEST_JSON_SCHEMA)).toBe(true);
  });

  it('lists every Stage 1 code among the Loader codes', () => {
    expect(PLUGIN_MANIFEST_ERROR_CODES).toEqual(expect.arrayContaining([...STAGE_ONE_CODES]));
    expect(new Set(PLUGIN_MANIFEST_ERROR_CODES).size).toBe(PLUGIN_MANIFEST_ERROR_CODES.length);
  });
});

describe('accepted manifests', () => {
  it('accepts PRD §4.1 as an official-index package and returns a frozen canonical copy', () => {
    const raw = research();
    const result = accepted(raw);
    expect(result.manifest).toEqual(equityResearch);
    expect(result.manifest).not.toBe(raw);
    expect(isDeepFrozen(result.manifest)).toBe(true);
    expect(result.declaredOperations).toBe(result.manifest.operations);
    expect(result.declaredOperations.map((operation) => operation.id)).toEqual(['compute-dcf', 'verify-note', 'publish-note']);
    raw.operations[0].description = 'changed after the parse';
    expect(result.declaredOperations[0]!.description).toBe(equityResearch.operations[0]!.description);
  });

  it('accepts PRD §4.2 at Stage 1; its Phase B view is the Stage 2 gate', () => {
    expect(accepted(clone(equityPanel)).declaredOperations).toEqual([]);
  });

  it('accepts the contract renewal pilot as a local-creator draft on a loopback test server', () => {
    const result = accepted(renewals(), 'local-creator');
    expect(result.declaredOperations[0]).toMatchObject({ tool: 'renewals_due', effect: 'read' });
    expect(result.declaredOperations[0]!.inputSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['days'],
      properties: { days: { type: 'integer', minimum: 1, maximum: 90 } },
    });
  });

  it('accepts null-prototype objects', () => {
    const withoutPrototype = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(withoutPrototype);
      if (value === null || typeof value !== 'object') return value;
      return Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).map(([key, member]) => [key, withoutPrototype(member)])));
    };
    accepted(withoutPrototype(research()));
  });

  it('accepts a 48-character plugin ID, 32-character local IDs and an unreserved first segment that starts like a reserved one', () => {
    const draft = research();
    draft.id = `com.aimpact.${'a'.repeat(36)}`;
    draft.toolsets[1].id = 'n'.repeat(32);
    draft.operations[1].toolset = 'n'.repeat(32);
    draft.operations[2].toolset = 'n'.repeat(32);
    expect(draft.id).toHaveLength(48);
    accepted(draft);
    const hostname = renewals();
    hostname.id = 'hostname.renewals';
    hostname.toolsets[0].url = 'https://renewals.example.com/mcp';
    accepted(hostname, 'peer-tofu');
  });

  it('rejects an unknown trust domain as a programming error', () => {
    expect(() => parsePluginManifest(research(), { trustDomain: 'anywhere' as PluginTrustDomain })).toThrow(TypeError);
  });
});

describe('plain data', () => {
  it('refuses keys that reach a prototype', () => {
    refusedWith(JSON.parse('{"__proto__": {"polluted": true}}'), 'manifest_prototype_polluted', '/__proto__');
    const draft = research();
    draft.operations[0].inputSchema.properties.constructor = { type: 'string' };
    refusedWith(draft, 'manifest_prototype_polluted', '/operations/0/inputSchema/properties/constructor');
  });

  it('refuses class instances and foreign prototypes', () => {
    class Author { readonly name = 'Someone'; }
    refusedWith({ ...research(), author: new Author() }, 'manifest_prototype_polluted', '/author');
    refusedWith({ ...research(), secrets: [Object.create({ key: 'TOKEN' })] }, 'manifest_prototype_polluted', '/secrets/0');
    refusedWith({ ...research(), requires: Object.setPrototypeOf(['mcpHub'], null) }, 'manifest_prototype_polluted', '/requires');
  });

  it('refuses accessors, symbols, non-enumerable properties and non-JSON values without reading them', () => {
    let read = false;
    const getter = research();
    Object.defineProperty(getter, 'name', { get: () => { read = true; return 'x'; }, enumerable: true });
    refusedWith(getter, 'manifest_invalid_schema', '/name');
    expect(read).toBe(false);

    const hidden = research();
    Object.defineProperty(hidden, 'description', { value: 'x', enumerable: false });
    refusedWith(hidden, 'manifest_invalid_schema', '/description');
    refusedWith({ ...research(), [Symbol('x')]: 1 }, 'manifest_invalid_schema', '');
    refusedWith({ ...research(), version: () => '1.0.0' }, 'manifest_invalid_schema', '/version');
    refusedWith({ ...research(), version: 1n }, 'manifest_invalid_schema', '/version');
    refusedWith({ ...research(), version: undefined }, 'manifest_invalid_schema', '/version');
    refusedWith({ ...research(), description: '\uD800' }, 'manifest_invalid_schema', '/description');
    const nan = research();
    nan.routines[0].schedule.minute = Number.NaN;
    refusedWith(nan, 'manifest_invalid_schema', '/routines/0/schedule/minute');
  });

  it('refuses sparse arrays, extra array properties and cycles', () => {
    const sparse = research();
    sparse.requires = ['mcpHub', , 'genUi']; // eslint-disable-line no-sparse-arrays
    refusedWith(sparse, 'manifest_invalid_schema', '/requires/1');
    const tagged = research();
    tagged.requires.extra = true;
    refusedWith(tagged, 'manifest_invalid_schema', '/requires/extra');
    const cyclic = research();
    cyclic.ui.self = cyclic.ui;
    refusedWith(cyclic, 'manifest_invalid_schema', '/ui/self');
  });

  it('accepts a value shared by two places, as a copy', () => {
    const shared = renewals();
    shared.operations.push({ ...shared.operations[0], id: 'renewals-soon', tool: 'renewals_soon' });
    const result = accepted(shared, 'local-creator');
    expect(result.declaredOperations[1]!.inputSchema).toEqual(result.declaredOperations[0]!.inputSchema);
  });

  it(`refuses a manifest over ${PLUGIN_MANIFEST_MAX_BYTES} canonical bytes`, () => {
    const issue = refusedWith({ ...research(), description: 'x'.repeat(PLUGIN_MANIFEST_MAX_BYTES) }, 'manifest_invalid_schema', '');
    expect(issue.detail).toMatch(/bytes as canonical JSON; the cap is 1048576/);
    refusedWith({ ...research(), requires: new Array(PLUGIN_MANIFEST_MAX_BYTES) }, 'manifest_invalid_schema', '');
  });

  it('refuses a document that is not an object', () => {
    expect(issuesOf(null)).toEqual([{ code: 'manifest_invalid_schema', pointer: '', detail: 'must be of type object' }]);
    expect(issuesOf(['x'])).toEqual([{ code: 'manifest_invalid_schema', pointer: '', detail: 'must be of type object' }]);
  });
});

describe('identifiers', () => {
  it.each(['byok.tools', 'host-tools.example', 'remote_a.b', 'bot.x', 'k8.cluster'])('reserves the first segment of %s', (id) => {
    const draft = research();
    draft.id = id;
    refusedWith(draft, 'manifest_namespace_reserved', '/id');
  });

  it('names the reserved prefixes in the detail', () => {
    const draft = research();
    draft.id = 'system.x';
    expect(refusedWith(draft, 'manifest_namespace_reserved', '/id').detail).toContain(PLUGIN_RESERVED_ID_PREFIXES.join(', '));
  });

  it('refuses a 49-character plugin ID', () => {
    const draft = research();
    draft.id = `com.aimpact.${'a'.repeat(37)}`;
    expect(draft.id).toHaveLength(49);
    refusedWith(draft, 'manifest_invalid_derived_id', '/id');
  });

  it.each([
    ['toolsets', (draft: Draft) => { draft.toolsets[1].id = 'research.notes'; }, '/toolsets/1/id'],
    ['operations', (draft: Draft) => { draft.operations[0].id = 'compute.dcf'; }, '/operations/0/id'],
    ['skills', (draft: Draft) => { draft.skills[0].id = 'statement.audit'; }, '/skills/0/id'],
    ['routines', (draft: Draft) => { draft.routines[0].id = 'daily.scan'; }, '/routines/0/id'],
    ['slots', (draft: Draft) => { draft.ui.slots[0].id = 'dcf.card'; }, '/ui/slots/0/id'],
    ['reports', (draft: Draft) => { draft.reports = [{ kind: 'dcf.summary', catalogId: 'aimpact-inc/gen-ui/standard/v1', component: 'Card' }]; }, '/reports/0/kind'],
  ])('refuses a dotted local ID in %s', (_, change, pointer) => {
    const draft = research();
    change(draft);
    refusedWith(draft, 'manifest_invalid_derived_id', pointer);
  });

  it('refuses a 33-character local ID and reports other ID shapes as schema errors', () => {
    const long = research();
    long.skills[0].id = 's'.repeat(33);
    refusedWith(long, 'manifest_invalid_derived_id', '/skills/0/id');
    const upper = research();
    upper.skills[0].id = 'Statement';
    expect(refusedWith(upper, 'manifest_invalid_schema', '/skills/0/id').detail).toMatch(/^does not match the pattern/);
  });
});

describe('trust domains', () => {
  it('keeps local.creator.* for local-creator drafts', () => {
    for (const trustDomain of ['peer-tofu', 'official-index'] as const) {
      const issues = issuesOf(renewals(), trustDomain);
      expect(issues.map((issue) => `${issue.code} ${issue.pointer}`)).toEqual([
        'manifest_trust_domain_mismatch /id',
        'manifest_trust_domain_mismatch /toolsets/0/url',
      ]);
    }
    const other = renewals();
    other.id = 'local.drafts.renewals';
    refusedWith(other, 'manifest_trust_domain_mismatch', '/id', 'local-creator');
  });

  it('keeps com.aimpact.* for official-index packages', () => {
    refusedWith(research(), 'manifest_trust_domain_mismatch', '/id', 'peer-tofu');
    refusedWith(research(), 'manifest_trust_domain_mismatch', '/id', 'local-creator');
  });

  it.each([
    ['http://localhost:43180/mcp', 'manifest_trust_domain_mismatch'],
    ['http://127.0.0.1:43180/mcp', 'manifest_trust_domain_mismatch'],
    ['https://localhost/mcp', 'manifest_trust_domain_mismatch'],
    ['https://renewals.localhost/mcp', 'manifest_trust_domain_mismatch'],
    ['https://2130706433/mcp', 'manifest_trust_domain_mismatch'],
    ['https://10.0.0.8:8443/mcp', 'manifest_trust_domain_mismatch'],
    ['https://0x7f.1/mcp', 'manifest_trust_domain_mismatch'],
    ['https://127.0.0.1./mcp', 'manifest_invalid_schema'],
    ['https://10.0.0.8./mcp', 'manifest_invalid_schema'],
    ['https://localhost.:8443/mcp', 'manifest_invalid_schema'],
    ['https://api.example.com:70000/mcp', 'manifest_invalid_schema'],
    ['https://1.2.3.4.5/mcp', 'manifest_invalid_schema'],
  ] as const)('refuses %s outside local-creator with %s, and inside it only when invalid', (url, code) => {
    const draft = renewals();
    draft.id = 'org.example.renewals';
    draft.toolsets[0].url = url;
    refusedWith(draft, code, '/toolsets/0/url', 'peer-tofu');
    const local = renewals();
    local.toolsets[0].url = url;
    if (code === 'manifest_invalid_schema') refusedWith(local, code, '/toolsets/0/url', 'local-creator');
    else accepted(local, 'local-creator');
  });

  it('applies the same rule to script network hosts and request hosts', () => {
    const draft = research();
    draft.toolsets[0].permissions.network.hosts.push('127.0.0.1');
    refusedWith(draft, 'manifest_trust_domain_mismatch', '/toolsets/0/permissions/network/hosts/1');
    const request = research();
    request.toolsets[0].permissions.network.hosts.push('*.dev.localhost');
    request.operations[0].requests.push({ host: 'api.dev.localhost', methods: ['GET'], pathPrefix: '/' });
    expect(issuesOf(request).map((issue) => `${issue.code} ${issue.pointer}`)).toEqual([
      'manifest_trust_domain_mismatch /toolsets/0/permissions/network/hosts/1',
      'manifest_trust_domain_mismatch /operations/0/requests/1/host',
    ]);
  });
});

describe('schema', () => {
  it('reports a missing tool description at its own pointer', () => {
    const draft = research();
    delete draft.operations[0].description;
    expect(refusedWith(draft, 'manifest_invalid_schema', '/operations/0/description').detail).toBe('is required');
  });

  it('reports unknown fields at the root and inside the branch the discriminator names', () => {
    const draft = research();
    draft.extra = true;
    draft.toolsets[0].foo = 1;
    draft.toolsets[0].credentials[0].placement.extra = 1;
    draft.ui.slots[1].surfaceId = 'x';
    expect(issuesOf(draft).map((issue) => `${issue.code} ${issue.pointer} ${issue.detail}`).sort()).toEqual([
      'manifest_invalid_schema /extra is not a known field',
      'manifest_invalid_schema /toolsets/0/credentials/0/placement/extra is not a known field',
      'manifest_invalid_schema /toolsets/0/foo is not a known field',
      'manifest_invalid_schema /ui/slots/1/surfaceId is not a known field',
    ]);
  });

  it('names the discriminator when no branch matches', () => {
    const draft = research();
    draft.toolsets[1].transport = 'websocket';
    draft.operations[0].effect = 'delete';
    delete draft.ui.slots[0].mode;
    expect(issuesOf(draft).map((issue) => `${issue.pointer} ${issue.detail}`)).toEqual([
      '/toolsets/1/transport must be one of "stdio", "http"',
      '/operations/0/effect must be one of "read", "write"',
      '/ui/slots/0/mode is required',
    ]);
  });

  it('checks the runtime against the entry extension and the bearer secret', () => {
    const entry = research();
    entry.toolsets[0].entry = './tools/server.py';
    refusedWith(entry, 'manifest_invalid_schema', '/toolsets/0/entry');
    const bearer = research();
    bearer.toolsets[1].auth = { kind: 'bearer-secret' };
    refusedWith(bearer, 'manifest_invalid_schema', '/toolsets/1/auth/secretKey');
    const extraKey = research();
    extraKey.toolsets[1].auth.secretKey = 'TUSHARE_TOKEN';
    expect(refusedWith(extraKey, 'manifest_invalid_schema', '/toolsets/1/auth/secretKey').detail).toBe('only bearer-secret auth takes a secretKey');
  });

  it('asks an a2ui binding for a surface or a component', () => {
    const draft = research();
    delete draft.ui.slots[0].component;
    expect(refusedWith(draft, 'manifest_invalid_schema', '/ui/slots/0').detail).toBe('needs surfaceId, or catalogId and component');
  });

  it('checks routine schedules with the shared schedule rules', () => {
    const both = research();
    both.routines[0].schedule.dayOfMonth = 3;
    expect(refusedWith(both, 'manifest_invalid_schema', '/routines/0/schedule').detail).toBe('cannot have both daysOfWeek and dayOfMonth');
    const unreachable = research();
    unreachable.routines[0].schedule = { minute: 0, hour: 9, dayOfMonth: 30, month: 2, tz: 'Asia/Shanghai' };
    refusedWith(unreachable, 'manifest_invalid_schema', '/routines/0/schedule');
    const zone = research();
    zone.routines[0].schedule.tz = 'Mars/Olympus';
    refusedWith(zone, 'manifest_invalid_schema', '/routines/0/schedule');
  });
});

describe('tool input schemas', () => {
  it('refuses a root that is not an object', () => {
    const draft = research();
    draft.operations[1].inputSchema = { type: 'string' };
    expect(refusedWith(draft, 'manifest_invalid_tool_schema', '/operations/1/inputSchema/type').detail).toBe('must be "object"');
  });

  it('refuses keywords outside the result-document subset, such as pattern', () => {
    const draft = research();
    draft.operations[0].inputSchema.properties.tsCode.pattern = '^\\d{6}\\.(SH|SZ)$';
    expect(refusedWith(draft, 'manifest_invalid_tool_schema', '/operations/0/inputSchema/properties/tsCode/pattern').detail)
      .toBe('pattern: keyword is outside the result schema subset');
  });

  it(`refuses an input schema over ${RESULT_SCHEMA_MAX_BYTES} bytes`, () => {
    const draft = research();
    draft.operations[0].inputSchema.description = 'x'.repeat(RESULT_SCHEMA_MAX_BYTES);
    refusedWith(draft, 'manifest_invalid_tool_schema', '/operations/0/inputSchema');
  });
});

describe('uniqueness and references', () => {
  it.each([
    ['secrets', (draft: Draft) => { draft.secrets.push({ key: 'TUSHARE_TOKEN', title: 'Again' }); }, '/secrets/1/key'],
    ['toolsets', (draft: Draft) => { draft.toolsets[1].id = 'equity-data'; draft.operations[1].toolset = 'equity-data'; draft.operations[2].toolset = 'equity-data'; }, '/toolsets/1/id'],
    ['operations', (draft: Draft) => { draft.operations.push({ ...draft.operations[1], tool: 'other_tool' }); }, '/operations/3/id'],
    ['tool bindings', (draft: Draft) => { draft.operations.push({ ...draft.operations[1], id: 'verify-again' }); }, '/operations/3/tool'],
    ['skills', (draft: Draft) => { draft.skills.push({ id: 'statement-audit', path: './skills/other/SKILL.md' }); }, '/skills/1/id'],
    ['routines', (draft: Draft) => { draft.routines.push(draft.routines[0]); }, '/routines/1/id'],
    ['slots', (draft: Draft) => { draft.ui.slots[1].id = 'dcf-card'; }, '/ui/slots/1/id'],
    ['reports', (draft: Draft) => {
      const report = { kind: 'dcf', catalogId: 'aimpact-inc/gen-ui/standard/v1', component: 'Card' };
      draft.reports = [report, report];
    }, '/reports/1/kind'],
  ])('refuses duplicate %s', (_, change, pointer) => {
    const draft = research();
    change(draft);
    expect(refusedWith(draft, 'manifest_duplicate_local_id', pointer).detail).toMatch(/^repeats \//);
  });

  it.each([
    ['an operation toolset', (draft: Draft) => { draft.operations[0].toolset = 'missing'; }, '/operations/0/toolset'],
    ['an undeclared credential secret', (draft: Draft) => { draft.toolsets[0].credentials[0].secret = 'OTHER_TOKEN'; }, '/toolsets/0/credentials/0/secret'],
    ['a credential host outside the network hosts', (draft: Draft) => { draft.toolsets[0].credentials[0].host = 'api.other.example'; }, '/toolsets/0/credentials/0/host'],
    ['a bearer secret', (draft: Draft) => { draft.toolsets[1].auth = { kind: 'bearer-secret', secretKey: 'NOTES_TOKEN' }; }, '/toolsets/1/auth/secretKey'],
    ['a request host outside the network hosts', (draft: Draft) => { draft.operations[0].requests[0].host = 'api.other.example'; }, '/operations/0/requests/0/host'],
    ['a read-back', (draft: Draft) => { draft.operations[2].confirmable.readbackOperationId = 'missing'; }, '/operations/2/confirmable/readbackOperationId'],
    ['a routine skill', (draft: Draft) => { draft.routines[0].requiredSkills = ['missing']; }, '/routines/0/requiredSkills/0'],
    ['a slot operation', (draft: Draft) => { draft.ui.slots[0].whenOperation = 'missing'; }, '/ui/slots/0/whenOperation'],
    ['a surface without surfacesPath', (draft: Draft) => { draft.ui.slots[0].surfaceId = 'dcf'; }, '/ui/slots/0/surfaceId'],
  ])('refuses %s that resolves to nothing', (_, change, pointer) => {
    const draft = research();
    change(draft);
    refusedWith(draft, 'manifest_unresolved_reference', pointer);
  });

  it('lets a wildcard network host cover its subdomains only', () => {
    const covered = research();
    covered.toolsets[0].permissions.network.hosts = ['*.tushare.pro'];
    covered.toolsets[0].credentials[0].host = 'api.tushare.pro';
    covered.operations[0].requests[0].host = '*.api.tushare.pro';
    accepted(covered);
    const apex = research();
    apex.toolsets[0].permissions.network.hosts = ['*.tushare.pro'];
    apex.toolsets[0].credentials[0].host = 'tushare.pro';
    apex.operations[0].requests[0].host = 'api.tushare.pro';
    refusedWith(apex, 'manifest_unresolved_reference', '/toolsets/0/credentials/0/host');
  });

  it('accepts a surface once surfacesPath declares the surfaces', () => {
    const draft = research();
    draft.ui.surfacesPath = './ui/surfaces.a2ui.json';
    draft.ui.slots[0] = { id: 'dcf-card', slot: 'chat.toolview', mode: 'a2ui', surfaceId: 'dcf' };
    accepted(draft);
  });
});

describe('write recovery', () => {
  it('refuses a read-back that names its own operation or a write', () => {
    const self = research();
    self.operations[2].confirmable.readbackOperationId = 'publish-note';
    expect(refusedWith(self, 'manifest_invalid_recovery', '/operations/2/confirmable/readbackOperationId').detail).toBe('a read-back cannot name its own operation');
    const write = research();
    write.operations.push({ ...write.operations[2], id: 'publish-draft', tool: 'publish_draft', confirmable: { title: 'Publish draft', risk: 'low', recovery: 'confirm' } });
    write.operations[2].confirmable.readbackOperationId = 'publish-draft';
    expect(refusedWith(write, 'manifest_invalid_recovery', '/operations/2/confirmable/readbackOperationId').detail).toBe('a read-back must name a read operation');
  });

  it('requires the idempotency key in the write input schema', () => {
    const draft = research();
    draft.operations[2].inputSchema.required = ['title', 'body'];
    expect(refusedWith(draft, 'manifest_invalid_recovery', '/operations/2/confirmable/idempotencyKeyField').detail).toMatch(/of this operation's inputSchema$/);
    const confirm = research();
    confirm.operations[2].confirmable = { title: 'Publish', risk: 'medium', recovery: 'confirm', idempotencyKeyField: 'missing' };
    refusedWith(confirm, 'manifest_invalid_recovery', '/operations/2/confirmable/idempotencyKeyField');
  });

  it("requires the idempotency key in the read-back's input schema", () => {
    const draft = research();
    draft.operations[1].inputSchema.required = [];
    expect(refusedWith(draft, 'manifest_invalid_recovery', '/operations/2/confirmable/idempotencyKeyField').detail)
      .toBe('"noteId" must be a required top-level property of the read-back\'s inputSchema (/operations/1/inputSchema)');
  });

  it('requires the read-back to accept every idempotency key the write accepts', () => {
    const integer = research();
    integer.operations[1].inputSchema.properties.noteId = { type: 'integer', minimum: 1, maximum: 1000 };
    expect(refusedWith(integer, 'manifest_invalid_recovery', '/operations/2/confirmable/idempotencyKeyField').detail)
      .toBe('"noteId" must have the same schema in the read-back\'s inputSchema (/operations/1/inputSchema/properties/noteId)');
    const shorter = research();
    shorter.operations[1].inputSchema.properties.noteId = { type: 'string', minLength: 1, maxLength: 8 };
    refusedWith(shorter, 'manifest_invalid_recovery', '/operations/2/confirmable/idempotencyKeyField');

    const described = research();
    described.operations[1].inputSchema.properties.noteId = { maxLength: 64, description: 'The published note', minLength: 1, type: 'string' };
    expect(parsePluginManifest(described, { trustDomain: 'official-index' }).ok).toBe(true);
  });
});

describe('issue bounds', () => {
  it(`reports at most ${PLUGIN_MANIFEST_MAX_ISSUES} issues with bounded details`, () => {
    const draft = research();
    for (let index = 0; index < 200; index += 1) draft[`extra${index}`] = index;
    const issues = issuesOf(draft);
    expect(issues).toHaveLength(PLUGIN_MANIFEST_MAX_ISSUES);
    const long = research();
    long.version = 'v'.repeat(60);
    for (const issue of issuesOf(long)) expect(issue.detail.length).toBeLessThanOrEqual(256);
  });
});
