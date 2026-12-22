import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SKILL_PACK_FILE_MAX_BYTES } from '@byok-sdk/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GRANTABLE_MCP_SERVER_NAME,
  MCP_SCHEMA_1_1_0,
  PLUGIN_SCHEMA_1_1_0,
  readPluginPackage,
} from './reader.ts';

const FIXTURES_DIR = path.resolve(import.meta.dirname, '__fixtures__');
const OBSERVATION_SOURCE = path.resolve(import.meta.dirname, '../../../../../packages/client/src/mcp/observation.ts');

const tmpDirs: string[] = [];

async function makeTmpDir(prefix = 'plugin-pkg-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, content, 'utf8');
  }
}

const VALID_MANIFEST = JSON.stringify({
  $schema: PLUGIN_SCHEMA_1_1_0,
  name: 'sample.plugin',
});

const VALID_SKILL = (name: string) => `---\nname: ${name}\ndescription: Valid ${name} skill.\n---\n\n# ${name}\n`;

const validMcp = (mcpServers: Record<string, unknown>) => JSON.stringify({
  $schema: MCP_SCHEMA_1_1_0,
  mcpServers,
});

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map(dir => fsp.rm(dir, { recursive: true, force: true })));
});

describe('readPluginPackage', () => {
  it('keeps GRANTABLE_MCP_SERVER_NAME identical to packages/client/src/mcp/observation.ts', async () => {
    const source = await fsp.readFile(OBSERVATION_SOURCE, 'utf8');
    const match = /^export const GRANTABLE_MCP_SERVER_NAME = (\/.+\/[a-z]*);$/mu.exec(source);
    expect(match?.[1]).toBeDefined();
    expect(GRANTABLE_MCP_SERVER_NAME.toString()).toBe(match![1]);
  });

  it('loads both standard sample packages with Skill and streamable-http server', async () => {
    const equity = await readPluginPackage(path.join(FIXTURES_DIR, 'cn-equity-research'));
    expect(equity.ok).toBe(true);
    if (!equity.ok) return;
    expect(equity.plugin.problems).toEqual([]);
    expect(equity.plugin.manifest.name).toBe('cn-equity-research');
    expect(equity.plugin.manifest.displayName).toBe('A股财报核验与估值工作台');
    expect(equity.plugin.skills.map(skill => skill.id)).toEqual(['statement-audit']);
    expect(equity.plugin.skills[0]?.files.map(file => file.path)).toEqual(['SKILL.md']);
    expect(equity.plugin.mcpServers).toEqual([
      { name: 'research-notes', transport: 'streamable-http', url: 'https://notes.example.com/mcp', headers: {} },
    ]);

    const renewals = await readPluginPackage(path.join(FIXTURES_DIR, 'contract-renewals'));
    expect(renewals.ok).toBe(true);
    if (!renewals.ok) return;
    expect(renewals.plugin.problems).toEqual([]);
    expect(renewals.plugin.manifest.name).toBe('contract-renewals');
    expect(renewals.plugin.skills.map(skill => skill.id)).toEqual(['renewal-summary']);
    expect(renewals.plugin.mcpServers).toEqual([
      { name: 'renewals', transport: 'streamable-http', url: 'http://127.0.0.1:43180/mcp', headers: {} },
    ]);
  });

  it('loads a manifest-only plugin, reports unknown top-level fields, and ignores extensions values', async () => {
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': JSON.stringify({
        $schema: PLUGIN_SCHEMA_1_1_0,
        name: 'acme.tools',
        version: 'not-semver-still-ok',
        author: { name: 'Acme', email: 'not-an-email', url: 'not-a-url' },
        keywords: ['ops'],
        extensions: { 'com.example.host': { anything: [1, null, { nested: true }] } },
        extraField: 123,
      }),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.skills).toEqual([]);
    expect(result.plugin.mcpServers).toEqual([]);
    expect(result.plugin.manifest.author).toEqual({ name: 'Acme', email: 'not-an-email', url: 'not-a-url' });
    expect(result.plugin.problems).toEqual([
      expect.objectContaining({ component: 'manifest', id: 'extraField', code: 'unknown_field' }),
    ]);
  });

  it.each([
    ['missing plugin.json', undefined, 'unreadable'],
    ['bad JSON', '{ not json', 'invalid_json'],
    ['non-object JSON', '[]', 'invalid_schema'],
    ['wrong $schema', JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/2.0.0/plugin.schema.json', name: 'ok' }), 'unsupported_schema_version'],
    ['uppercase name', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'Bad-Name' }), 'invalid_name'],
    ['double hyphen name', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'has--double' }), 'invalid_name'],
    ['double dot name', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'too..dots' }), 'invalid_name'],
    ['leading hyphen name', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: '-start' }), 'invalid_name'],
    ['65-char name', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'a'.repeat(65) }), 'invalid_name'],
    ['bad keywords type', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'ok', keywords: [1] }), 'invalid_schema'],
    ['unknown author field', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'ok', author: { handle: '@x' } }), 'invalid_schema'],
    ['non-object extensions value', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'ok', extensions: { 'com.example.x': 'bad' } }), 'invalid_schema'],
  ] as const)('refuses the whole package on %s', async (_label, content, expectedCode) => {
    const root = await makeTmpDir();
    if (content !== undefined) await writeTree(root, { 'plugin.json': content });
    await writeTree(root, { 'skills/good/SKILL.md': VALID_SKILL('good') });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]).toMatchObject({ component: 'manifest', code: expectedCode });
  });

  it('isolates bad component types so the sibling component still loads', async () => {
    const wrongSkills = await makeTmpDir();
    await writeTree(wrongSkills, {
      'plugin.json': VALID_MANIFEST,
      skills: 'not a directory',
      'mcp.json': validMcp({ api: { type: 'streamable-http', url: 'https://api.example.com/mcp' } }),
    });
    const res1 = await readPluginPackage(wrongSkills);
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(res1.plugin.skills).toEqual([]);
    expect(res1.plugin.mcpServers).toHaveLength(1);
    expect(res1.plugin.problems).toContainEqual(expect.objectContaining({ component: 'skills', id: null, code: 'wrong_file_kind' }));

    const badMcpVersion = await makeTmpDir();
    await writeTree(badMcpVersion, {
      'plugin.json': VALID_MANIFEST,
      'skills/good/SKILL.md': VALID_SKILL('good'),
      'mcp.json': JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: {} }),
    });
    const res2 = await readPluginPackage(badMcpVersion);
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.plugin.skills.map(s => s.id)).toEqual(['good']);
    expect(res2.plugin.mcpServers).toEqual([]);
    expect(res2.plugin.problems).toContainEqual(expect.objectContaining({ component: 'mcp', id: null, code: 'unsupported_schema_version' }));

    const badMcpTop = await makeTmpDir();
    await writeTree(badMcpTop, {
      'plugin.json': VALID_MANIFEST,
      'skills/good/SKILL.md': VALID_SKILL('good'),
      'mcp.json': JSON.stringify({ $schema: MCP_SCHEMA_1_1_0, mcpServers: {}, extra: true }),
    });
    const res3 = await readPluginPackage(badMcpTop);
    expect(res3.ok).toBe(true);
    if (!res3.ok) return;
    expect(res3.plugin.skills.map(s => s.id)).toEqual(['good']);
    expect(res3.plugin.mcpServers).toEqual([]);
    expect(res3.plugin.problems).toContainEqual(expect.objectContaining({ component: 'mcp', id: null, code: 'invalid_schema' }));

    const badMcpJson = await makeTmpDir();
    await writeTree(badMcpJson, {
      'plugin.json': VALID_MANIFEST,
      'skills/good/SKILL.md': VALID_SKILL('good'),
      'mcp.json': '{ broken json',
    });
    const res4 = await readPluginPackage(badMcpJson);
    expect(res4.ok).toBe(true);
    if (!res4.ok) return;
    expect(res4.plugin.skills.map(s => s.id)).toEqual(['good']);
    expect(res4.plugin.mcpServers).toEqual([]);
    expect(res4.plugin.problems).toContainEqual(expect.objectContaining({ component: 'mcp', id: null, code: 'invalid_json' }));
  });

  it('rejects symlink escapes at manifest, component, and skill boundaries while accepting inside-root links', async () => {
    const outside = await makeTmpDir('plugin-outside-');
    await writeTree(outside, {
      'plugin.json': VALID_MANIFEST,
      'mcp.json': validMcp({ api: { type: 'streamable-http', url: 'https://api.example.com/mcp' } }),
      'secret.md': VALID_SKILL('escape'),
    });

    // Manifest resolving outside root refuses the whole package.
    const manifestEscape = await makeTmpDir();
    await fsp.symlink(path.join(outside, 'plugin.json'), path.join(manifestEscape, 'plugin.json'));
    const manifestRes = await readPluginPackage(manifestEscape);
    expect(manifestRes.ok).toBe(false);
    if (!manifestRes.ok) {
      expect(manifestRes.problems[0]).toMatchObject({ component: 'manifest', id: null, code: 'path_escape' });
    }

    // Component-level symlink escape (mcp.json -> outside) isolates MCP; skills still load.
    const componentEscape = await makeTmpDir();
    await writeTree(componentEscape, {
      'plugin.json': VALID_MANIFEST,
      'skills/good/SKILL.md': VALID_SKILL('good'),
    });
    await fsp.symlink(path.join(outside, 'mcp.json'), path.join(componentEscape, 'mcp.json'));
    const compRes = await readPluginPackage(componentEscape);
    expect(compRes.ok).toBe(true);
    if (compRes.ok) {
      expect(compRes.plugin.skills.map(s => s.id)).toEqual(['good']);
      expect(compRes.plugin.mcpServers).toEqual([]);
      expect(compRes.plugin.problems).toContainEqual(expect.objectContaining({ component: 'mcp', id: null, code: 'path_escape' }));
    }

    // Skill symlink escape + inside-root symlinks accepted in the same plugin.
    const mixed = await makeTmpDir();
    await writeTree(mixed, {
      'plugin.json': VALID_MANIFEST,
      'shared/mcp.json': validMcp({ api: { type: 'streamable-http', url: 'https://api.example.com/mcp' } }),
      'shared/glossary.md': 'Shared notes\n',
      'skills/good/SKILL.md': VALID_SKILL('good'),
      'skills/bad-link/SKILL.md': VALID_SKILL('bad-link'),
      'skills/bad-path/SKILL.md': VALID_SKILL('bad-path'),
      'skills/bad-path/-leading-dash.md': 'unsafe path segment\n',
      'skills/nested-only/deeper/SKILL.md': VALID_SKILL('deeper'),
    });
    await fsp.symlink('./shared/mcp.json', path.join(mixed, 'mcp.json'));
    await fsp.mkdir(path.join(mixed, 'skills/good/references'), { recursive: true });
    await fsp.mkdir(path.join(mixed, 'skills/bad-entry'), { recursive: true });
    await fsp.symlink('../../../shared/glossary.md', path.join(mixed, 'skills/good/references/glossary.md'));
    await fsp.symlink(path.join(outside, 'secret.md'), path.join(mixed, 'skills/bad-entry/SKILL.md'));
    await fsp.symlink(path.join(outside, 'secret.md'), path.join(mixed, 'skills/bad-link/leak.md'));

    const mixedRes = await readPluginPackage(mixed);
    expect(mixedRes.ok).toBe(true);
    if (!mixedRes.ok) return;
    expect(mixedRes.plugin.mcpServers.map(s => s.name)).toEqual(['api']);
    expect(mixedRes.plugin.skills.map(s => s.id)).toEqual(['good']);
    expect(mixedRes.plugin.skills[0]?.files).toEqual([
      { path: 'SKILL.md', content: VALID_SKILL('good') },
      { path: 'references/glossary.md', content: 'Shared notes\n' },
    ]);
    expect(mixedRes.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'skills', id: 'bad-entry', code: 'path_escape' }),
      expect.objectContaining({ component: 'skills', id: 'bad-link', code: 'path_escape' }),
      expect.objectContaining({ component: 'skills', id: 'bad-path', code: 'skill_unsafe_path' }),
    ]));
  });

  it.each([
    ['non-loopback HTTP', 'http://api.example.com/mcp'],
    ['localhost subdomain HTTP', 'http://sub.localhost/mcp'],
    ['unspecified IPv4 HTTP', 'http://0.0.0.0/mcp'],
    ['private LAN HTTP', 'http://10.0.0.8/mcp'],
    ['non-loopback IPv6 HTTP', 'http://[::]/mcp'],
    ['trailing dot localhost HTTP (#3446)', 'http://localhost./mcp'],
    ['trailing dot localhost HTTPS (#3446)', 'https://localhost.:8443/mcp'],
    ['trailing dot IPv4 HTTP (#3446)', 'http://127.0.0.1./mcp'],
    ['trailing dot IPv4 HTTPS (#3446)', 'https://127.0.0.1./mcp'],
    ['port above 65535 (#3446)', 'https://api.example.com:65536/mcp'],
    ['five-part IPv4 (#3446)', 'https://1.2.3.4.5/mcp'],
    ['user info', 'https://user:pass@api.example.com/mcp'],
    ['fragment', 'https://api.example.com/mcp#frag'],
    ['empty fragment', 'https://api.example.com/mcp#'],
    ['non-HTTP scheme', 'ftp://api.example.com/mcp'],
    ['relative URL', '/mcp'],
  ] as const)('rejects bad remote MCP address: %s (%s)', async (_label, badUrl) => {
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'mcp.json': validMcp({
        bad: { type: 'streamable-http', url: badUrl },
        good: { type: 'streamable-http', url: 'http://[::1]:8080/mcp', headers: { 'X-Tenant': 'public' }, extensions: { 'com.example.x': { ok: 1 } } },
      }),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.mcpServers).toEqual([
      { name: 'good', transport: 'streamable-http', url: 'http://[::1]:8080/mcp', headers: { 'X-Tenant': 'public' } },
    ]);
    expect(result.plugin.problems).toContainEqual(expect.objectContaining({ component: 'mcp', id: 'bad', code: 'mcp_invalid_url' }));
  });

  it('rejects duplicate-case headers, invalid header fields, and unknown server fields', async () => {
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'mcp.json': validMcp({
        dup_header: { type: 'streamable-http', url: 'https://api.example.com/mcp', headers: { 'X-Tenant': 'a', 'x-tenant': 'b' } },
        bad_header_name: { type: 'streamable-http', url: 'https://api.example.com/mcp', headers: { 'Bad Name': 'ok' } },
        bad_header_val: { type: 'streamable-http', url: 'https://api.example.com/mcp', headers: { 'X-Tenant': 'a\r\nX-Evil: 1' } },
        extra_field: { type: 'streamable-http', url: 'https://api.example.com/mcp', timeoutMs: 5000 },
        ok: { type: 'streamable-http', url: 'http://localhost:3000/mcp' },
      }),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.mcpServers.map(s => s.name)).toEqual(['ok']);
    expect(result.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'mcp', id: 'dup_header', code: 'mcp_invalid_header' }),
      expect.objectContaining({ component: 'mcp', id: 'bad_header_name', code: 'mcp_invalid_header' }),
      expect.objectContaining({ component: 'mcp', id: 'bad_header_val', code: 'mcp_invalid_header' }),
      expect.objectContaining({ component: 'mcp', id: 'extra_field', code: 'invalid_schema' }),
    ]));
  });

  it('rejects ungrantable and reserved MCP server names (#3448)', async () => {
    const longName = 'a'.repeat(65);
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'mcp.json': validMcp({
        'quotes.get': { type: 'streamable-http', url: 'https://api.example.com/mcp' },
        [longName]: { type: 'streamable-http', url: 'https://api.example.com/mcp' },
        byokagentmemory: { type: 'streamable-http', url: 'https://api.example.com/mcp' },
        valid_server: { type: 'streamable-http', url: 'https://api.example.com/mcp' },
      }),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.mcpServers.map(s => s.name)).toEqual(['valid_server']);
    expect(result.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'mcp', id: 'quotes.get', code: 'mcp_invalid_server_name' }),
      expect.objectContaining({ component: 'mcp', id: longName, code: 'mcp_invalid_server_name' }),
      expect.objectContaining({ component: 'mcp', id: 'byokagentmemory', code: 'mcp_invalid_server_name' }),
    ]));
  });

  it('skips stdio and sse transports as unsupported while loading streamable-http', async () => {
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'mcp.json': validMcp({
        local: { type: 'stdio', command: './bin/server' },
        legacy: { type: 'sse', url: 'https://legacy.example.com/sse' },
        remote: { type: 'streamable-http', url: 'https://api.example.com/mcp' },
      }),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.mcpServers.map(s => s.name)).toEqual(['remote']);
    expect(result.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'mcp', id: 'local', code: 'mcp_unsupported_transport' }),
      expect.objectContaining({ component: 'mcp', id: 'legacy', code: 'mcp_unsupported_transport' }),
    ]));
  });

  it('skips bad Skills (script file, shebang, executable bit, bad frontmatter, size cap) while valid sibling loads', async () => {
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'skills/good/SKILL.md': VALID_SKILL('good'),
      'skills/has-script/SKILL.md': VALID_SKILL('has-script'),
      'skills/has-script/scripts/run.sh': 'echo hi\n',
      'skills/has-shebang/SKILL.md': VALID_SKILL('has-shebang'),
      'skills/has-shebang/notes.txt': '#!/bin/sh\necho hi\n',
      'skills/is-exec/SKILL.md': VALID_SKILL('is-exec'),
      'skills/is-exec/notes.md': 'plain text\n',
      'skills/bad-fm/SKILL.md': '---\nname: bad-fm\ndescription: x\nallowed-tools: Bash\n---\n',
      'skills/wrong-name/SKILL.md': VALID_SKILL('other-name'),
      'skills/oversize/SKILL.md': VALID_SKILL('oversize'),
      'skills/oversize/huge.txt': 'x'.repeat(SKILL_PACK_FILE_MAX_BYTES + 1),
    });
    await fsp.chmod(path.join(root, 'skills/is-exec/notes.md'), 0o755);

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.skills.map(s => s.id)).toEqual(['good']);
    expect(result.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'skills', id: 'has-script', code: 'skill_executable_forbidden' }),
      expect.objectContaining({ component: 'skills', id: 'has-shebang', code: 'skill_executable_forbidden' }),
      expect.objectContaining({ component: 'skills', id: 'is-exec', code: 'skill_executable_forbidden' }),
      expect.objectContaining({ component: 'skills', id: 'bad-fm', code: 'skill_invalid_frontmatter' }),
      expect.objectContaining({ component: 'skills', id: 'wrong-name', code: 'skill_invalid_frontmatter' }),
      expect.objectContaining({ component: 'skills', id: 'oversize', code: 'size_limit_exceeded' }),
    ]));
  });
});
