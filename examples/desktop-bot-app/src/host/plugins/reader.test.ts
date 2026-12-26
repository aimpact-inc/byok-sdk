import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MCP_SCHEMA_1_1_0,
  PLUGIN_SCHEMA_1_1_0,
  readPluginPackage,
} from './reader.ts';

const FIXTURES_DIR = path.resolve(import.meta.dirname, '__fixtures__');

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
  it('loads both standard sample packages with Skill and streamable-http server', async () => {
    const equity = await readPluginPackage(path.join(FIXTURES_DIR, 'cn-equity-research'));
    expect(equity.ok).toBe(true);
    if (!equity.ok) return;
    expect(equity.plugin.problems).toEqual([]);
    expect(equity.plugin.manifest.name).toBe('cn-equity-research');
    expect(equity.plugin.manifest.displayName).toBe('A股财报核验与估值工作台');
    expect(equity.plugin.skills.map(skill => skill.id)).toEqual(['statement-audit']);
    expect(equity.plugin.skills[0]?.dir).toBe(path.join(equity.plugin.root, 'skills/statement-audit'));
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
    ['Windows reserved device name (con)', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'con' }), 'invalid_name'],
    ['Windows reserved device stem (nul.plugin)', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'nul.plugin' }), 'invalid_name'],
    ['Windows reserved device name (com1)', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'com1' }), 'invalid_name'],
    ['Windows reserved device name (lpt9)', JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'lpt9' }), 'invalid_name'],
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
      'shared/linked/SKILL.md': VALID_SKILL('linked'),
      'skills/good/SKILL.md': VALID_SKILL('good'),
      'skills/nested-only/deeper/SKILL.md': VALID_SKILL('deeper'),
    });
    await fsp.symlink('./shared/mcp.json', path.join(mixed, 'mcp.json'));
    await fsp.mkdir(path.join(mixed, 'skills/bad-entry'), { recursive: true });
    await fsp.symlink('../shared/linked', path.join(mixed, 'skills/linked'));
    await fsp.symlink(path.join(outside, 'secret.md'), path.join(mixed, 'skills/bad-entry/SKILL.md'));
    await fsp.symlink(outside, path.join(mixed, 'skills/bad-dir'));

    const mixedRes = await readPluginPackage(mixed);
    expect(mixedRes.ok).toBe(true);
    if (!mixedRes.ok) return;
    expect(mixedRes.plugin.mcpServers.map(s => s.name)).toEqual(['api']);
    expect(mixedRes.plugin.skills.map(s => [s.id, s.dir])).toEqual([
      ['good', path.join(mixedRes.plugin.root, 'skills/good')],
      ['linked', path.join(mixedRes.plugin.root, 'shared/linked')],
    ]);
    expect(mixedRes.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'skills', id: 'bad-entry', code: 'path_escape' }),
      expect.objectContaining({ component: 'skills', id: 'bad-dir', code: 'path_escape' }),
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

  it('reads a Skill with scripts and skips a Skill whose SKILL.md is not usable', async () => {
    const root = await makeTmpDir();
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'skills/pdf/SKILL.md': '---\nname: pdf\ndescription: Valid pdf skill.\ncompatibility: Python 3.12\nmetadata:\n  author: acme\nallowed-tools: Bash Read\n---\n',
      'skills/pdf/scripts/extract.py': '#!/usr/bin/env python3\nprint("ok")\n',
      'skills/lower-case/skill.md': VALID_SKILL('lower-case'),
      'skills/bad-fm/SKILL.md': '---\nname: bad-fm\ndescription: x\nmodel: other\n---\n',
      'skills/wrong-name/SKILL.md': VALID_SKILL('other-name'),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.skills).toEqual([
      { id: 'pdf', name: 'pdf', description: 'Valid pdf skill.', dir: path.join(result.plugin.root, 'skills/pdf') },
    ]);
    expect(result.plugin.problems).toEqual([
      expect.objectContaining({ component: 'skills', id: 'bad-fm', code: 'skill_invalid_frontmatter' }),
      expect.objectContaining({ component: 'skills', id: 'wrong-name', code: 'skill_invalid_frontmatter' }),
    ]);
  });

  it('accepts omitted $schema, demolab-shaped packages, and vendor plugin layouts with fail-closed precedence', async () => {
    const demolab = await makeTmpDir('plugin-demolab-');
    await writeTree(demolab, {
      'plugin.json': JSON.stringify({
        name: 'demolab',
        displayName: 'Gemini DemoLab',
        version: '1.3.0',
        description: 'Gemini team skills.',
        author: { name: 'Google' },
        repository: 'https://github.com/google-gemini/demolab',
        license: 'Apache-2.0',
      }),
      'skills/deep-research/SKILL.md': VALID_SKILL('deep-research'),
      'skills/gemini-frontend-design/SKILL.md': VALID_SKILL('gemini-frontend-design'),
      'skills/research-visuals/SKILL.md': VALID_SKILL('research-visuals'),
      'skills/nano-banana-parallax/SKILL.md': [
        '---',
        'name: nano-banana-parallax',
        'description: >-',
        '  Builds scroll-driven 4K multi-plane 2.5D parallax storytelling websites using',
        "  Gemini Nano Banana 3's native transparency and Playwright contrast QA.",
        'license: Apache-2.0',
        'metadata:',
        '  author: Google Gemini',
        '---',
        '# Parallax',
        '',
      ].join('\n'),
      'mcp.json': JSON.stringify({
        mcpServers: { api: { type: 'streamable-http', url: 'https://api.example.com/mcp' } },
      }),
    });
    const demolabRes = await readPluginPackage(demolab);
    expect(demolabRes.ok).toBe(true);
    if (!demolabRes.ok) return;
    expect(demolabRes.plugin.manifest.$schema).toBeUndefined();
    expect(demolabRes.plugin.problems).toEqual([]);
    expect(demolabRes.plugin.skills.map(s => s.id)).toEqual([
      'deep-research', 'gemini-frontend-design', 'nano-banana-parallax', 'research-visuals',
    ]);
    expect(demolabRes.plugin.mcpServers.map(s => s.name)).toEqual(['api']);

    const claude = await makeTmpDir('plugin-claude-');
    await writeTree(claude, {
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'claude-pkg', version: '1.0.0', commands: './commands', hooks: './hooks/hooks.json' }),
      'hooks/hooks.json': '{}',
      '.mcp.json': JSON.stringify({
        remote: { type: 'http', url: 'https://claude.example.com/mcp' },
        local: { command: 'npx', args: ['-y', 'srv'] },
        legacy: { type: 'sse', url: 'https://legacy.example.com/sse' },
      }),
      'skills/c-skill/SKILL.md': VALID_SKILL('c-skill'),
    });
    const claudeRes = await readPluginPackage(claude);
    expect(claudeRes.ok).toBe(true);
    if (!claudeRes.ok) return;
    expect(claudeRes.plugin.manifest.name).toBe('claude-pkg');
    expect(claudeRes.plugin.skills.map(s => s.id)).toEqual(['c-skill']);
    expect(claudeRes.plugin.mcpServers.map(s => s.name)).toEqual(['remote']);
    expect(claudeRes.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'manifest', id: 'hooks', code: 'hooks_unsupported' }),
      expect.objectContaining({ component: 'manifest', id: 'hooks/hooks.json', code: 'hooks_unsupported' }),
      expect.objectContaining({ component: 'mcp', id: 'local', code: 'mcp_unsupported_transport' }),
      expect.objectContaining({ component: 'mcp', id: 'legacy', code: 'mcp_unsupported_transport' }),
    ]));

    for (const [dir, name] of [['.codex-plugin', 'codex-pkg'], ['.cursor-plugin', 'cursor-pkg']] as const) {
      const pkg = await makeTmpDir(`plugin-${name}-`);
      await writeTree(pkg, {
        [`${dir}/plugin.json`]: JSON.stringify({ name, version: '1.3.0', skills: './skills' }),
        'skills/v-skill/SKILL.md': VALID_SKILL('v-skill'),
      });
      const res = await readPluginPackage(pkg);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.plugin.manifest.name).toBe(name);
      expect(res.plugin.skills.map(s => s.id)).toEqual(['v-skill']);
      expect(res.plugin.problems).toEqual([]);
    }

    const brokenRoot = await makeTmpDir('plugin-precedence-');
    await writeTree(brokenRoot, {
      'plugin.json': '{ broken json',
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'fallback' }),
    });
    const precRes = await readPluginPackage(brokenRoot);
    expect(precRes.ok).toBe(false);
    if (!precRes.ok) expect(precRes.problems[0]).toMatchObject({ component: 'manifest', code: 'invalid_json' });

    const badSkills = await makeTmpDir('plugin-bad-skills-');
    await writeTree(badSkills, { '.claude-plugin/plugin.json': JSON.stringify({ name: 'esc', skills: '../outside' }) });
    const escSkillsRes = await readPluginPackage(badSkills);
    expect(escSkillsRes.ok).toBe(false);
    if (!escSkillsRes.ok) expect(escSkillsRes.problems[0]).toMatchObject({ component: 'manifest', code: 'path_escape' });

    const badMcpPath = await makeTmpDir('plugin-bad-mcp-');
    await writeTree(badMcpPath, { '.claude-plugin/plugin.json': JSON.stringify({ name: 'esc-mcp', mcpServers: '../secret.json' }) });
    const escMcpRes = await readPluginPackage(badMcpPath);
    expect(escMcpRes.ok).toBe(false);
    if (!escMcpRes.ok) expect(escMcpRes.problems[0]).toMatchObject({ component: 'manifest', code: 'path_escape' });

    const reservedSkillsPath = await makeTmpDir('plugin-reserved-skills-path-');
    await writeTree(reservedSkillsPath, { '.claude-plugin/plugin.json': JSON.stringify({ name: 'win-path', skills: './con' }) });
    const resSkillsPath = await readPluginPackage(reservedSkillsPath);
    expect(resSkillsPath.ok).toBe(false);
    if (!resSkillsPath.ok) expect(resSkillsPath.problems[0]).toMatchObject({ component: 'manifest', code: 'path_escape' });
  });

  it('reports hooks.json and hooks/hooks.json as non-fatal hooks_unsupported and skips Windows reserved skill names', async () => {
    const root = await makeTmpDir('plugin-hooks-win-');
    await writeTree(root, {
      'plugin.json': VALID_MANIFEST,
      'hooks.json': JSON.stringify({ hooks: {} }),
      'hooks/hooks.json': JSON.stringify({ hooks: {} }),
      'skills/good/SKILL.md': VALID_SKILL('good'),
      ...(process.platform === 'win32' ? {} : {
        'skills/nul/SKILL.md': VALID_SKILL('nul'),
        'skills/aux.skill/SKILL.md': VALID_SKILL('aux.skill'),
      }),
    });

    const result = await readPluginPackage(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugin.skills.map(s => s.id)).toEqual(['good']);
    expect(result.plugin.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'manifest', id: 'hooks.json', code: 'hooks_unsupported' }),
      expect.objectContaining({ component: 'manifest', id: 'hooks/hooks.json', code: 'hooks_unsupported' }),
      ...(process.platform === 'win32' ? [] : [
        expect.objectContaining({ component: 'skills', id: 'nul', code: 'invalid_name' }),
        expect.objectContaining({ component: 'skills', id: 'aux.skill', code: 'invalid_name' }),
      ]),
    ]));
  });
});
