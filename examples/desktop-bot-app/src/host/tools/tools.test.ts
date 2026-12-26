import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SKILL_PACK_FILE_MAX_BYTES,
  SKILL_PACK_MAX_BYTES,
  SKILL_PACK_MAX_FILES,
  isSkillPackPathSafe,
} from '@byok-sdk/device';
import { describe, expect, it, vi } from 'vitest';
import { CATALOG, catalogEntryFolder, materializeCatalogEntry, type CatalogEntry } from './catalog.ts';
import { productCatalog, toolsDomain } from './domain.ts';
import { catalogRuntimePath } from './dependency-plan.ts';
import { missingFor, needsCheck, type NeedsCheck } from './needs.ts';
import { logicalId, programResolver, scanAgentTools, type ScanPlaces } from './scan.ts';

const INSTALL_WAIT = { timeout: 5_000 };

function skill(root: string, name: string, description = 'Does a thing'): string {
  const folder = path.join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: "${description}"\n---\n# ${name}\n`);
  return folder;
}

function home(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tools-scan-'));
  skill(path.join(dir, '.claude', 'skills'), 'Make Slides', 'Builds a deck');
  mkdirSync(path.join(dir, '.claude', 'skills', 'no-skill-md'), { recursive: true });
  writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
    mcpServers: {
      fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
      notion: { type: 'http', url: 'https://mcp.notion.com/mcp' },
      github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'secret' } },
    },
    projects: { '/x': { mcpServers: { local: { command: 'node', args: ['x.js'] } } } },
  }));
  skill(path.join(dir, '.codex', 'skills'), 'pdf');
  writeFileSync(path.join(dir, '.codex', 'config.toml'), [
    'model = "gpt-5"',
    '[mcp_servers.time]',
    'command = "uvx"',
    'args = ["mcp-server-time"]',
    '[mcp_servers.off]',
    'command = "x"',
    'enabled = false',
    '[mcp_servers.missing]',
    'command = "bunx"',
    'args = ["some-server"]',
  ].join('\n'));
  return dir;
}

/** `npx` and `uvx` are on this pretend computer; nothing else is. */
const PROGRAMS: Record<string, string> = { npx: '/usr/local/bin/npx', uvx: '/usr/local/bin/uvx' };
const at = (dir: string, env: ScanPlaces['env'] = {}): ScanPlaces => ({ home: dir, env, resolveProgram: command => PROGRAMS[command] });

const none = { skillPaths: new Set<string>(), toolsets: new Map() };

describe('Settings › Tools: import from my AIs (#2896)', () => {
  it('makes a logical id from a name, or none', () => {
    expect(logicalId('Make Slides')).toBe('make-slides');
    expect(logicalId('  PDF__tools ')).toBe('pdf-tools');
    expect(logicalId('数据')).toBeUndefined();
  });

  it("lists user-wide Claude and Codex skills and servers, and says why one can't come in", async () => {
    const dir = home();
    const found = await scanAgentTools(at(dir), none);
    const brief = found.map(({ key, status, id, description }) => ({ key, status, id, description }));
    expect(brief).toEqual([
      { key: 'claude:skill:Make Slides', status: 'importable', id: 'make-slides', description: 'Builds a deck' },
      { key: 'claude:mcp:fetch', status: 'importable', id: 'fetch', description: undefined },
      { key: 'claude:mcp:github', status: 'needs_key', id: 'github', description: undefined },
      { key: 'claude:mcp:notion', status: 'remote', id: 'notion', description: undefined },
      { key: 'codex:skill:pdf', status: 'importable', id: 'pdf', description: 'Does a thing' },
      { key: 'codex:mcp:missing', status: 'needs_program', id: 'missing', description: undefined },
      { key: 'codex:mcp:off', status: 'unsupported', id: 'off', description: undefined },
      { key: 'codex:mcp:time', status: 'importable', id: 'time', description: undefined },
    ]);
    expect(JSON.stringify(found)).not.toContain('secret');
    // A program named without a path is saved by the absolute path the SDK requires.
    expect(found.find(tool => tool.key === 'claude:mcp:fetch')?.server).toEqual({ command: '/usr/local/bin/uvx', args: ['mcp-server-fetch'] });
  });

  it('follows CLAUDE_CONFIG_DIR and CODEX_HOME, and finds nothing where nothing is set up', async () => {
    const dir = home();
    const moved = mkdtempSync(path.join(tmpdir(), 'tools-moved-'));
    skill(path.join(moved, 'skills'), 'notes');
    const found = await scanAgentTools(at(dir, { CLAUDE_CONFIG_DIR: moved, CODEX_HOME: path.join(moved, 'nope') }), none);
    expect(found.map(tool => tool.key)).toEqual(['claude:skill:notes']);
    expect(await scanAgentTools(at(mkdtempSync(path.join(tmpdir(), 'tools-empty-'))), none)).toEqual([]);
  });

  it('imports through the Settings controllers, takes a free id, and marks what is already added', async () => {
    const dir = home();
    const skills: { id: string; source: { path: string } }[] = [{ id: 'pdf', source: { path: '/elsewhere/pdf' } }];
    const toolsets: { id: string; servers: { command: string; args: string[] }[] }[] = [{ id: 'fetch', servers: [{ command: 'node', args: ['other-fetch.js'] }] }];
    let changed = 0;
    const context = {
      changed: () => { changed += 1; },
      skills: {
        list: async () => ({ revision: `s${skills.length}`, skills }),
        add: async ({ id, path: folder, expectedRevision }: { id: string; path: string; expectedRevision: string }) => {
          expect(expectedRevision).toBe(`s${skills.length}`);
          skills.push({ id, source: { path: folder } });
          return { ok: true as const, library: { revision: `s${skills.length}`, skills } };
        },
      },
      mcpToolsets: {
        toolsets: async () => ({ revision: `t${toolsets.length}`, toolsets }),
        saveToolset: async ({ id, config }: { id: string; config: { mcpServers: Record<string, { command: string; args: string[] }> } }) => {
          const server = config.mcpServers[id]!;
          toolsets.push({ id, servers: [{ command: server.command, args: server.args }] });
          return { ok: true as const, registry: { revision: `t${toolsets.length}`, toolsets } };
        },
      },
    } as unknown as Parameters<typeof toolsDomain>[0];
    const domain = toolsDomain(context, { places: async () => at(dir), catalogRoot: path.join(dir, 'catalog') });

    const result = await domain.handlers['tools.import']({
      keys: ['claude:skill:Make Slides', 'codex:skill:pdf', 'claude:mcp:fetch', 'claude:mcp:notion', 'nope'],
    });
    expect(result.results).toEqual([
      { key: 'claude:skill:Make Slides', ok: true, id: 'make-slides' },
      { key: 'codex:skill:pdf', ok: true, id: 'pdf-codex' },
      { key: 'claude:mcp:fetch', ok: true, id: 'fetch-claude' },
      { key: 'claude:mcp:notion', ok: false, code: 'tool_not_importable', message: 'This tool cannot be imported now.' },
      { key: 'nope', ok: false, code: 'tool_not_importable', message: 'This tool cannot be imported now.' },
    ]);
    expect(toolsets[1]).toEqual({ id: 'fetch-claude', servers: [{ command: '/usr/local/bin/uvx', args: ['mcp-server-fetch'] }] });
    expect(changed).toBe(1);
    const status = Object.fromEntries(result.found.map(tool => [tool.key, tool.status]));
    expect(status).toMatchObject({ 'claude:skill:Make Slides': 'added', 'codex:skill:pdf': 'added', 'claude:mcp:fetch': 'added', 'codex:mcp:time': 'importable' });
    // The Claude fetch went in under its fallback id, so a fresh scan counts it as added, not importable.
    const rescan = await domain.handlers['tools.scan'](undefined);
    expect(rescan.found.find(tool => tool.key === 'claude:mcp:fetch')?.status).toBe('added');
    await expect(domain.handlers['tools.import']({ keys: [] })).rejects.toThrow('Invalid import parameters');
  });

  it('finds a program on PATH as an absolute path, and only a runnable one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tools-path-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'uvx'), '#!/bin/sh\n');
    chmodSync(path.join(bin, 'uvx'), 0o755);
    writeFileSync(path.join(bin, 'plain'), 'not runnable');
    const resolve = programResolver({ PATH: ['relative/bin', bin].join(':') }, 'linux');
    expect(resolve('uvx')).toBe(path.join(bin, 'uvx'));
    expect(resolve(path.join(bin, 'uvx'))).toBe(path.join(bin, 'uvx'));
    expect(resolve('plain')).toBeUndefined();
    expect(resolve('npx')).toBeUndefined();
    expect(resolve('-x')).toBeUndefined();
    expect(resolve('bin/uvx')).toBeUndefined();
  });
});

function installFixture(entries: readonly CatalogEntry[], options: NonNullable<Parameters<typeof toolsDomain>[1]['dependencies']>, needs?: NeedsCheck) {
  const root = mkdtempSync(path.join(tmpdir(), 'catalog-install-'));
  const skills: { id: string; source: { path: string } }[] = [];
  const changed = vi.fn();
  const daemon = { activeTaskCount: 0 };
  const context = {
    changed,
    daemon: { status: () => daemon },
    skills: {
      list: async () => ({ revision: `s${skills.length}`, skills }),
      add: async ({ id, path: folder }: { id: string; path: string }) => {
        skills.push({ id, source: { path: folder } });
        return { ok: true as const };
      },
    },
    mcpToolsets: { toolsets: async () => ({ revision: 't0', toolsets: [] }) },
  } as unknown as Parameters<typeof toolsDomain>[0];
  const domain = toolsDomain(context, {
    entries, catalogRoot: path.join(root, 'catalog'), places: async () => at(root, { PATH: path.join(root, 'existing-bin') }),
    dependencies: { platform: 'darwin', arch: 'x64', ...options }, ...(needs === undefined ? {} : { needs }),
  });
  const card = async (id: string) => (await domain.handlers['tools.catalog'](undefined)).entries.find(entry => entry.id === id)!;
  return { root, domain, skills, changed, card, daemon };
}

function testCard(id: string, needs: CatalogEntry['needs']): CatalogEntry {
  return { ...CATALOG.find(entry => entry.id === 'weekly-report')!, id, needs };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const archiveBytes = 'fake archive content';
const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex');
const micromambaMetadata = () => Response.json({
  tag_name: '2.10.0-0', assets: [{ name: 'micromamba-osx-64', digest: `sha256:${archiveDigest}` }],
});

describe('Settings › Tools: install catalog dependencies (#2903)', () => {
  it('refuses a micromamba archive with a different release digest before running it', async () => {
    const run = vi.fn();
    const fetch = vi.fn(async (url: string) => url.startsWith('https://api.github.com/') ? micromambaMetadata() : new Response('different archive'));
    const { root, domain, card, skills } = installFixture([testCard('needs-python', { programs: ['python3'] })], { fetch: fetch as typeof globalThis.fetch, run });
    try {
      expect((await card('needs-python')).install).toEqual({ supported: true, items: [{ kind: 'files', bytes: expect.any(Number) }] });
      expect(await domain.handlers['tools.install']({ id: 'needs-python' })).toEqual({ queued: true });
      await vi.waitFor(async () => expect((await card('needs-python')).progress).toMatchObject({ state: 'failed', error: 'checksum' }), INSTALL_WAIT);
      expect(run).not.toHaveBeenCalled();
      expect(existsSync(path.join(root, 'env', 'installed.json'))).toBe(false);
      expect(skills).toEqual([]);
    } finally {
      await domain.close?.();
    }
  });

  it('cancels an active download without running the installer or adding the skill', async () => {
    const started = deferred<void>();
    const run = vi.fn();
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url.startsWith('https://api.github.com/')) return micromambaMetadata();
      started.resolve();
      return new Promise<Response>((_resolve, reject) => options.signal!.addEventListener('abort', () => reject(options.signal!.reason), { once: true }));
    });
    const { domain, card, skills } = installFixture([testCard('needs-python', { programs: ['python3'] })], { fetch: fetch as typeof globalThis.fetch, run });
    try {
      await domain.handlers['tools.install']({ id: 'needs-python' });
      await started.promise;
      expect((await card('needs-python')).progress?.state).toBe('downloading');
      expect(await domain.handlers['tools.installCancel']({ id: 'needs-python' })).toEqual({ cancelled: true });
      await vi.waitFor(async () => expect((await card('needs-python')).progress).toMatchObject({ state: 'failed', error: 'cancelled' }), INSTALL_WAIT);
      expect(run).not.toHaveBeenCalled();
      expect(skills).toEqual([]);
    } finally {
      await domain.close?.();
    }
  });

  it.skipIf(process.platform === 'win32')('queues two cards behind one LibreOffice extraction and adds both after rechecking', async () => {
    const started = deferred<void>();
    const download = deferred<Response>();
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/stable/')) return new Response('<a href="26.8.2/">old</a><a href="26.8.3/">latest</a>');
      expect(url).toContain('/26.8.3/mac/x86_64/LibreOffice_26.8.3_MacOS_x86-64.dmg');
      if (url.endsWith('.sha256')) return new Response(`${archiveDigest}  LibreOffice_26.8.3_MacOS_x86-64.dmg`);
      started.resolve();
      return download.promise;
    });
    const run = vi.fn(async (file: string, args: readonly string[]) => {
      if (file !== '/usr/bin/ditto') return;
      const bin = path.join(args[1]!, 'Contents', 'MacOS');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'soffice'), '', { mode: 0o755 });
    });
    const { root, domain, card, skills, daemon } = installFixture(['word', 'slides'].map(id => testCard(id, { programs: ['soffice'] })),
      { fetch: fetch as typeof globalThis.fetch, run }, async () => ({
        programs: new Set(existsSync(path.join(root, 'libreoffice', 'installed.json')) ? [] : ['soffice']), modules: new Set(),
      }));
    try {
      await domain.handlers['tools.install']({ id: 'word' });
      await started.promise;
      await domain.handlers['tools.install']({ id: 'slides' });
      expect((await card('slides')).progress?.state).toBe('queued');
      download.resolve(new Response(archiveBytes));
      await vi.waitFor(async () => expect((await card('slides')).status).toBe('added'), INSTALL_WAIT);
      expect(skills.map(skill => skill.id)).toEqual(['word', 'slides']);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(run.mock.calls.map(([file, args]) => [file, args[0]])).toEqual([
        ['/usr/bin/hdiutil', 'attach'], ['/usr/bin/ditto', expect.any(String)], ['/usr/bin/hdiutil', 'detach'],
      ]);
      expect(await domain.handlers['tools.installed'](undefined)).toEqual({ items: [{ kind: 'libreoffice', bytes: expect.any(Number) }] });
      // A Bot task that started with LibreOffice on its PATH keeps it until it ends.
      daemon.activeTaskCount = 1;
      expect(await domain.handlers['tools.uninstall']({ kind: 'libreoffice' })).toEqual({ ok: false, code: 'in_use' });
      expect((await domain.handlers['tools.installed'](undefined)).items).toHaveLength(1);
      daemon.activeTaskCount = 0;
      expect(await domain.handlers['tools.uninstall']({ kind: 'libreoffice' })).toEqual({ ok: true });
      expect(await domain.handlers['tools.installed'](undefined)).toEqual({ items: [] });
      expect((await card('slides')).status).toBe('needs_program');
      expect(skills).toHaveLength(2);
    } finally {
      download.resolve(new Response(archiveBytes));
      await domain.close?.();
    }
  });

  it.skipIf(process.platform === 'win32')('counts LibreOffice in the user Applications folder without managing or downloading it', async () => {
    const fetch = vi.fn();
    const { root, domain, card } = installFixture([testCard('word', { programs: ['soffice'] })], { fetch });
    try {
      const bin = path.join(root, 'Applications', 'LibreOffice.app', 'Contents', 'MacOS');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'soffice'), '', { mode: 0o755 });
      expect((await card('word')).status).toBe('addable');
      await domain.handlers['tools.install']({ id: 'word' });
      await vi.waitFor(async () => expect((await card('word')).status).toBe('added'), INSTALL_WAIT);
      expect(fetch).not.toHaveBeenCalled();
      expect(await domain.handlers['tools.installed'](undefined)).toEqual({ items: [] });
    } finally {
      await domain.close?.();
    }
  });

  it.skipIf(process.platform === 'win32')('puts the managed env on PATH and extends it only with missing tools', async () => {
    const fetch = vi.fn(async (url: string) => url.startsWith('https://api.github.com/') ? micromambaMetadata() : new Response(archiveBytes));
    const run = vi.fn(async (_file: string, args: readonly string[]) => {
      const prefix = args[args.indexOf('--prefix') + 1]!;
      const bin = path.join(prefix, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
      if (args.includes('pandoc')) writeFileSync(path.join(bin, 'pandoc'), '', { mode: 0o755 });
    });
    const { root, domain, card, skills } = installFixture([
      testCard('slides', { programs: ['node'], python: [{ module: 'PIL', package: 'Pillow' }, { module: 'pptx', package: 'python-pptx' }] }),
      testCard('word', { programs: ['pandoc'] }),
    ], { fetch: fetch as typeof globalThis.fetch, run });
    try {
      const bin = path.join(root, 'existing-bin');
      mkdirSync(bin);
      writeFileSync(path.join(bin, 'node'), '', { mode: 0o755 });
      await domain.handlers['tools.install']({ id: 'slides' });
      await vi.waitFor(async () => expect((await card('slides')).status).toBe('added'), INSTALL_WAIT);
      const args = run.mock.calls[0]![1];
      expect(args.slice(-3)).toEqual(['python=3.12', 'pillow', 'python-pptx']);
      const env = await catalogRuntimePath(root, { PATH: bin }, 'darwin', root);
      expect(env.PATH.split(path.delimiter)).toEqual([path.join(args[args.indexOf('--prefix') + 1]!, 'bin'), bin]);
      await domain.handlers['tools.install']({ id: 'word' });
      await vi.waitFor(async () => expect((await card('word')).status).toBe('added'), INSTALL_WAIT);
      expect(run.mock.calls[1]![1].slice(-4)).toEqual(['python=3.12', 'pillow', 'python-pptx', 'pandoc']);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(skills.map(skill => skill.id)).toEqual(['slides', 'word']);
    } finally {
      await domain.close?.();
    }
  });

  it('keeps a LibreOffice card unsupported on Linux when soffice is missing', async () => {
    const fetch = vi.fn();
    const missing: NeedsCheck = async () => ({ programs: new Set(['soffice']), modules: new Set() });
    const { domain, card } = installFixture([testCard('word', { programs: ['soffice'] })], { platform: 'linux', fetch }, missing);
    try {
      expect((await card('word')).install).toEqual({ supported: false, items: [{ kind: 'libreoffice', bytes: expect.any(Number) }] });
      await domain.handlers['tools.install']({ id: 'word' });
      await vi.waitFor(async () => expect((await card('word')).progress).toMatchObject({ state: 'failed', error: 'unsupported_platform' }), INSTALL_WAIT);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await domain.close?.();
    }
  });
});

describe('Settings › Tools: the catalog (#2896)', () => {
  const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const pinned = (files: Record<string, string>): CatalogEntry => ({
    id: 'pinned', category: 'docs', publisher: 'anthropic', verified: true, featured: true, addedOn: '2026-12-08',
    source: {
      kind: 'github', repo: 'owner/repo', commit: 'abc', folder: 'skills/pinned',
      files: Object.entries(files).map(([file, text]) => ({ path: file, bytes: Buffer.byteLength(text), sha256: sha(text) })),
    },
  });
  const serve = (files: Record<string, string>, asked: string[] = []) => (async (url: string | URL | Request) => {
    const key = String(url);
    asked.push(key);
    const file = Object.keys(files).find(name => key.endsWith(`/${name}`));
    return file === undefined ? new Response('missing', { status: 404 }) : new Response(files[file]);
  }) as typeof fetch;

  const allFound: NeedsCheck = async () => ({ programs: new Set(), modules: new Set() });

  it('excludes a product-replaced skill from both catalog and install without changing the reference catalog', async () => {
    const { card, domain } = installFixture(productCatalog(['xlsx']), {}, allFound);
    expect(await card('xlsx')).toBeUndefined();
    expect(await card('pdf')).toMatchObject({ id: 'pdf' });
    for (const method of ['tools.add', 'tools.install'] as const) {
      await expect(domain.handlers[method]({ id: 'xlsx' })).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(productCatalog().some(entry => entry.id === 'xlsx')).toBe(true);
  });

  it('every entry has a unique id that the skill library takes, and files that fit its pack rules', () => {
    const ids = CATALOG.map(entry => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of CATALOG) {
      expect(logicalId(entry.id)).toBe(entry.id);
      expect(entry.addedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const files = entry.source.kind === 'github'
        ? entry.source.files.map(file => ({ path: file.path, bytes: file.bytes }))
        : Object.entries(entry.source.files).map(([file, text]) => ({ path: file, bytes: Buffer.byteLength(text) }));
      expect(files.map(file => file.path)).toContain('SKILL.md');
      expect(files.length).toBeLessThanOrEqual(SKILL_PACK_MAX_FILES);
      expect(files.reduce((sum, file) => sum + file.bytes, 0)).toBeLessThanOrEqual(SKILL_PACK_MAX_BYTES);
      for (const file of files) {
        expect(isSkillPackPathSafe(file.path)).toBe(true);
        expect(file.bytes).toBeLessThanOrEqual(SKILL_PACK_FILE_MAX_BYTES);
      }
      if (entry.source.kind === 'bundled') expect(entry.source.files['SKILL.md']).toMatch(new RegExp(`^---\nname: ${entry.id}\n`));
    }
  });

  it('downloads a pinned folder from its commit, checks every file, and reuses it once there', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'catalog-'));
    const files = { 'SKILL.md': '---\nname: pinned\n---\n', 'scripts/run.py': 'print(1)\n' };
    const asked: string[] = [];
    const folder = await materializeCatalogEntry(root, pinned(files), serve(files, asked));
    expect(folder).toBe(catalogEntryFolder(root, pinned(files)));
    expect(asked).toEqual([
      'https://raw.githubusercontent.com/owner/repo/abc/skills/pinned/SKILL.md',
      'https://raw.githubusercontent.com/owner/repo/abc/skills/pinned/scripts/run.py',
    ]);
    expect(readFileSync(path.join(folder, 'scripts', 'run.py'), 'utf8')).toBe('print(1)\n');
    await materializeCatalogEntry(root, pinned(files), serve({}, asked));
    expect(asked).toHaveLength(2);
  });

  it('refuses a file that differs from the pin, or a download that fails, and leaves nothing behind', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'catalog-'));
    const files = { 'SKILL.md': '---\nname: pinned\n---\n' };
    await expect(materializeCatalogEntry(root, pinned(files), serve({ 'SKILL.md': 'changed' })))
      .rejects.toMatchObject({ code: 'catalog_content_mismatch' });
    await expect(materializeCatalogEntry(root, pinned(files), serve({})))
      .rejects.toMatchObject({ code: 'catalog_download_failed' });
    expect(existsSync(catalogEntryFolder(root, pinned(files)))).toBe(false);
  });

  it('says what a skill still needs on this computer, and refuses to add it until then', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'catalog-needs-'));
    const context = {
      changed: () => {},
      skills: { list: async () => ({ revision: 's0', skills: [] }) },
      mcpToolsets: { toolsets: async () => ({ revision: 't0', toolsets: [] }) },
    } as unknown as Parameters<typeof toolsDomain>[0];
    let found: Awaited<ReturnType<NeedsCheck>> = { programs: new Set(), modules: new Set(['pdfplumber']) };
    const asked: unknown[] = [];
    const needs: NeedsCheck = async (programs, modules) => {
      asked.push({ programs, modules });
      return found;
    };
    const domain = toolsDomain(context, { places: async () => at(dir), catalogRoot: path.join(dir, 'catalog'), fetch: serve({}), needs });
    const pdf = async () => (await domain.handlers['tools.catalog'](undefined)).entries.find(entry => entry.id === 'pdf')!;
    expect(await pdf()).toMatchObject({ status: 'needs_program', missing: [{ kind: 'python', name: 'pdfplumber' }] });
    expect(asked[0]).toMatchObject({ programs: expect.arrayContaining(['python3']), modules: expect.arrayContaining(['pypdf', 'pdfplumber']) });
    expect(await domain.handlers['tools.add']({ id: 'pdf' })).toMatchObject({ ok: false, code: 'catalog_needs_program' });

    // Without Python the program line says so, and the packages wait for it.
    found = { programs: new Set(['python3']), modules: new Set() };
    expect((await pdf()).missing).toEqual([{ kind: 'program', name: 'python3' }]);
    // A skill that needs nothing is addable either way.
    const weekly = (await domain.handlers['tools.catalog'](undefined)).entries.find(entry => entry.id === 'weekly-report');
    expect(weekly).toMatchObject({ status: 'addable', missing: [] });
  });

  it('lists missing programs first, then Python packages by install name', () => {
    const needs = { programs: ['soffice', 'node'] as const, python: [{ module: 'pptx', package: 'python-pptx' }, { module: 'lxml', package: 'lxml' }] };
    expect(missingFor(needs, { programs: new Set(['soffice']), modules: new Set(['pptx']) })).toEqual([
      { kind: 'program', name: 'soffice' },
      { kind: 'python', name: 'python-pptx' },
    ]);
  });

  it.skipIf(process.platform === 'win32')('asks the Python on PATH which modules it lacks, and finds programs on PATH', async () => {
    const bin = mkdtempSync(path.join(tmpdir(), 'catalog-bin-'));
    writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\necho \'["pdfplumber"]\'\n');
    chmodSync(path.join(bin, 'python3'), 0o755);
    writeFileSync(path.join(bin, 'pandoc'), '#!/bin/sh\n');
    chmodSync(path.join(bin, 'pandoc'), 0o755);
    const check = needsCheck({ PATH: bin }, 'linux');
    const found = await check(['python3', 'pandoc', 'soffice'], ['pypdf', 'pdfplumber']);
    expect([...found.programs]).toEqual(['soffice']);
    expect([...found.modules]).toEqual(['pdfplumber']);
    // A Python that fails to answer counts every module as missing.
    writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nexit 1\n');
    expect([...(await check([], ['pypdf'])).modules]).toEqual(['pypdf']);
  });

  it('adds a bundled entry through the skill library, under a free id, and marks it added', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'catalog-domain-'));
    const skills: { id: string; source: { path: string } }[] = [{ id: 'weekly-report', source: { path: '/elsewhere' } }];
    let changed = 0;
    const context = {
      changed: () => { changed += 1; },
      skills: {
        list: async () => ({ revision: `s${skills.length}`, skills }),
        add: async ({ id, path: folder }: { id: string; path: string }) => {
          skills.push({ id, source: { path: folder } });
          return { ok: true as const, library: { revision: `s${skills.length}`, skills } };
        },
      },
      mcpToolsets: { toolsets: async () => ({ revision: 't0', toolsets: [] }) },
    } as unknown as Parameters<typeof toolsDomain>[0];
    const domain = toolsDomain(context, { places: async () => at(dir), catalogRoot: path.join(dir, 'catalog'), fetch: serve({}), needs: allFound });

    const before = await domain.handlers['tools.catalog'](undefined);
    expect(before.entries.map(entry => entry.id)).toEqual(CATALOG.map(entry => entry.id));
    expect(before.entries.every(entry => entry.status === 'addable')).toBe(true);

    const added = await domain.handlers['tools.add']({ id: 'weekly-report' });
    expect(added).toMatchObject({ ok: true, id: 'weekly-report-app' });
    expect(added.entries.find(entry => entry.id === 'weekly-report')?.status).toBe('added');
    expect(readFileSync(path.join(skills.at(-1)!.source.path, 'SKILL.md'), 'utf8')).toContain('# 写周报');
    expect(changed).toBe(1);

    expect(await domain.handlers['tools.add']({ id: 'weekly-report' })).toMatchObject({ ok: false, code: 'tool_already_added' });
    // A pinned download that fails says so and adds nothing.
    expect(await domain.handlers['tools.add']({ id: 'pdf' })).toMatchObject({ ok: false, code: 'catalog_download_failed' });
    expect(skills).toHaveLength(2);
    await expect(domain.handlers['tools.add']({ id: 'nope' })).rejects.toThrow('Invalid catalog entry');
  });
});
