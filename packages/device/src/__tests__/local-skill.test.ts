import { describe, expect, it } from 'vitest';
import { contentHash } from '@byok-sdk/kernel';
import {
  SKILL_PACK_ENTRY_PATH,
  SKILL_PACK_FILE_MAX_BYTES,
  type SkillPackFile,
  checkSkillPackFileContent,
  isSkillPackPathSafe,
  parseLocalSkillEntry,
  skillPackContentHashInput,
} from '../local-skill';

function hashOf(seed: string): ReturnType<typeof contentHash> {
  // A fixed-shape stand-in: this package has no crypto, and every assertion
  // below is about the COMPARISON, never about the digest function.
  const hex = seed.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a');
  return contentHash(`sha256:${hex}`);
}

const ENTRY_TEXT = ['---', 'name: long-task-git-workflow', 'description: Manage a long task.', '---', '', 'Body.', ''].join('\n');

function file(path: string, content: string): SkillPackFile {
  return {
    path,
    contentHash: hashOf(path.replace(/[^0-9a-f]/g, '')),
    byteSize: new TextEncoder().encode(content).length,
  };
}

function skill(overrides: Partial<Parameters<typeof skillPackContentHashInput>[0]> = {}) {
  return {
    name: 'long-task-git-workflow',
    version: '0.0.0',
    description: 'Manage a long task.',
    files: [file(SKILL_PACK_ENTRY_PATH, ENTRY_TEXT)],
    ...overrides,
  };
}

const parseSkillFrontmatter = (text: string) => parseLocalSkillEntry(text).frontmatter;

describe('path safety', () => {
  it.each([
    ['a parent-directory hop', '../etc/passwd'],
    ['a nested parent-directory hop', 'docs/../../etc/passwd'],
    ['a bare parent segment', '..'],
    ['an absolute posix path', '/etc/passwd'],
    ['a windows absolute path', 'C:/Windows/system32'],
    ['a UNC path', '\\\\host\\share'],
    ['a backslash separator', 'docs\\guide.md'],
    ['a home-relative path', '~/.ssh/authorized_keys'],
    ['an empty segment', 'docs//guide.md'],
    ['a trailing slash', 'docs/'],
    ['a dotfile', '.env'],
    ['a nested dotfile', 'docs/.env'],
    ['an option-like segment', '-rf'],
    ['a nested option-like segment', 'scripts/--help'],
    ['a NUL byte', 'docs/guide\u0000.md'],
    ['a newline', 'docs/guide\n.md'],
  ])('refuses %s', (_label, path) => {
    expect(isSkillPackPathSafe(path)).toBe(false);
  });

  it('accepts an ordinary relative path and the entry file', () => {
    expect(isSkillPackPathSafe(SKILL_PACK_ENTRY_PATH)).toBe(true);
    expect(isSkillPackPathSafe('references/git-ledger.md')).toBe(true);
  });

  it('accepts a Python package file whose name starts with an underscore (#2896)', () => {
    expect(isSkillPackPathSafe('scripts/office/helpers/__init__.py')).toBe(true);
    expect(isSkillPackPathSafe('_shared/notes.md')).toBe(true);
  });

  it('refuses a traversal path at the byte gate too', () => {
    // Defense in depth: the byte-level check re-evaluates the path, so a caller
    // that built a `SkillPackFile` some other way still cannot write outside.
    const declared = { ...file('docs/guide.md', 'x'), path: '../escape.md' } as SkillPackFile;
    const check = checkSkillPackFileContent(declared, {
      byteSize: declared.byteSize,
      contentHash: declared.contentHash,
    });
    expect(check).toEqual({ ok: false, reason: 'path-unsafe', detail: expect.any(String) });
  });
});

describe('byte-level limits', () => {
  const declared = file('docs/guide.md', 'hello');

  it('accepts bytes that match the declaration', () => {
    expect(
      checkSkillPackFileContent(declared, { byteSize: declared.byteSize, contentHash: declared.contentHash }),
    ).toEqual({ ok: true, bytes: declared.byteSize });
  });

  it('refuses a size the declaration did not promise', () => {
    expect(
      checkSkillPackFileContent(declared, { byteSize: declared.byteSize + 1, contentHash: declared.contentHash }),
    ).toMatchObject({ ok: false, reason: 'size-mismatch' });
  });

  it('refuses bytes whose hash disagrees', () => {
    expect(
      checkSkillPackFileContent(declared, { byteSize: declared.byteSize, contentHash: hashOf('beef') }),
    ).toMatchObject({ ok: false, reason: 'hash-mismatch' });
  });

  it('enforces the file cap on the OBSERVED size, not the declared one', () => {
    // The whole point: a small declaration attached to a huge response must not
    // pass. `size-mismatch` would also fire here, so the assertion is that the
    // CAP fires first — the check must not admit the bytes long enough to
    // compare them.
    const understated: SkillPackFile = { ...declared, byteSize: 5 };
    expect(
      checkSkillPackFileContent(understated, {
        byteSize: SKILL_PACK_FILE_MAX_BYTES + 1,
        contentHash: declared.contentHash,
      }),
    ).toMatchObject({ ok: false, reason: 'file-over-cap' });
  });
});

describe('content hash input', () => {
  it('keeps the hashed bytes, so an unchanged local skill keeps its contentHash', () => {
    const entry = file(SKILL_PACK_ENTRY_PATH, ENTRY_TEXT);
    expect(skillPackContentHashInput(skill())).toBe(
      `byok-skill-pack-v1\nlong-task-git-workflow\n0.0.0\n19\nManage a long task.\n1\nSKILL.md\n${entry.contentHash as string}\n${entry.byteSize}\n`,
    );
  });

  it('is order-independent over the file list', () => {
    const a = file('docs/a.md', 'a');
    const b = file('docs/b.md', 'bb');
    const entry = file(SKILL_PACK_ENTRY_PATH, ENTRY_TEXT);
    expect(skillPackContentHashInput(skill({ files: [entry, a, b] }))).toBe(
      skillPackContentHashInput(skill({ files: [b, entry, a] })),
    );
  });

  it('changes when any addressed field changes', () => {
    const base = skillPackContentHashInput(skill());
    expect(skillPackContentHashInput(skill({ version: '1.0.1' }))).not.toBe(base);
    expect(skillPackContentHashInput(skill({ description: 'Something else.' }))).not.toBe(base);
    expect(
      skillPackContentHashInput(skill({ files: [file(SKILL_PACK_ENTRY_PATH, `${ENTRY_TEXT}extra`)] })),
    ).not.toBe(base);
  });

  it('cannot be forged by shifting a description across the field boundary', () => {
    // The length prefix is why: without it, a description ending in a newline
    // could impersonate the field that follows it.
    expect(skillPackContentHashInput(skill({ description: 'a\n1' }))).not.toBe(
      skillPackContentHashInput(skill({ description: 'a', version: '1.0.0' })),
    );
  });
});

describe('SKILL.md frontmatter', () => {
  it('accepts the agentskills.io shape', () => {
    expect(parseSkillFrontmatter(ENTRY_TEXT)).toEqual({
      name: 'long-task-git-workflow',
      description: 'Manage a long task.',
    });
  });

  it('accepts quoted values', () => {
    const text = ['---', 'name: "pack-a"', "description: 'It does a thing.'", '---', 'body'].join('\n');
    expect(parseSkillFrontmatter(text)).toEqual({ name: 'pack-a', description: 'It does a thing.' });
  });

  it('reads YAML quote escapes inside a quoted value (#2896)', () => {
    const doubled = ['---', 'name: xlsx', 'description: "Like \\"the xlsx in my downloads\\" or C:\\\\data"', '---'].join('\n');
    expect(parseSkillFrontmatter(doubled).description).toBe('Like "the xlsx in my downloads" or C:\\data');
    const single = ['---', 'name: xlsx', "description: 'It''s a sheet.'", '---'].join('\n');
    expect(parseSkillFrontmatter(single).description).toBe("It's a sheet.");
  });

  it.each([
    ['no opening delimiter', 'name: pack-a\ndescription: x\n'],
    ['no closing delimiter', '---\nname: pack-a\ndescription: x\n'],
    ['a missing name', '---\ndescription: x\n---\n'],
    ['a missing description', '---\nname: pack-a\n---\n'],
    ['a duplicate key', '---\nname: pack-a\nname: pack-b\ndescription: x\n---\n'],
    ['an empty value', '---\nname: pack-a\ndescription:\n---\n'],
    ['a non key: value line', '---\nname: pack-a\ndescription: x\n- listy\n---\n'],
    ['an invalid name', '---\nname: Pack A\ndescription: x\n---\n'],
    ['an unescaped quote inside double quotes', '---\nname: pack-a\ndescription: "a "b" c"\n---\n'],
    ['an unknown escape inside double quotes', '---\nname: pack-a\ndescription: "line\\nbreak"\n---\n'],
    ['a lone quote inside single quotes', "---\nname: pack-a\ndescription: 'it's'\n---\n"],
  ])('refuses frontmatter with %s', (_label, text) => {
    expect(() => parseSkillFrontmatter(text)).toThrowError(
      expect.objectContaining({ code: 'skill_pack_frontmatter_invalid' }),
    );
  });

  it('accepts a license line, which names terms and asks nothing of a runtime (#2896)', () => {
    const text = ['---', 'name: pdf', 'description: Works with PDF files.', 'license: Complete terms in LICENSE.txt', '---', ''].join('\n');
    expect(parseSkillFrontmatter(text)).toEqual({ name: 'pdf', description: 'Works with PDF files.', license: 'Complete terms in LICENSE.txt' });
  });

  it('cuts compatibility, metadata and allowed-tools out of a local entry and keeps the rest byte for byte', () => {
    const body = '\n# Heading\r\n\n---\nallowed-tools: in the body\n';
    const head = '---\nname: local\ndescription: "Reads \\"docs\\""';
    const entry = parseLocalSkillEntry(
      `${head}\ncompatibility: Needs git\nmetadata:\n  author: acme\n\n  nested:\n    hooks: x\nallowed-tools:\n  - Bash(git:*)\n  - Read\nlicense: MIT\n---${body}`,
    );
    expect(entry).toEqual({
      frontmatter: { name: 'local', description: 'Reads "docs"', license: 'MIT' },
      entryText: `${head}\nlicense: MIT\n---${body}`,
    });
    const plain = '---\nname: plain\n\ndescription: Unchanged.\n---\nBody.\n';
    expect(parseLocalSkillEntry(plain).entryText).toBe(plain);
  });

  it.each([
    'hooks: ./setup.sh',
    'env: PATH',
    'metadata:\n  author: acme\nhooks: ./setup.sh',
    'license: MIT\n  hooks: ./setup.sh',
    'metadata: a\rhooks: ./setup.sh',
    'allowed-tools: Read\nallowed-tools: Bash',
  ])('refuses a local entry with %j', (lines) => {
    expect(() => parseLocalSkillEntry(`---\nname: a\ndescription: b\n${lines}\n---\n`)).toThrowError(
      expect.objectContaining({ code: 'skill_pack_frontmatter_invalid' }),
    );
  });

  it('parses bounded YAML 1.2 block scalars and preserves them when stripping local fields', () => {
    const parallax = [
      '---',
      'name: nano-banana-parallax',
      'description: >-',
      '  Builds scroll-driven 4K multi-plane 2.5D parallax storytelling websites using',
      "  Gemini Nano Banana 3's native transparency and Playwright contrast QA. Use",
      '  when creating an immersive scroll-driven 2.5D microsite or layered visual',
      '  story.',
      'license: Apache-2.0',
      'metadata:',
      '  author: Google Gemini',
      '  origin: gemini-original',
      '  version: "1.0.0"',
      '---',
      '# Nano Banana Parallax',
      '',
    ].join('\n');
    const local = parseLocalSkillEntry(parallax);
    expect(local.frontmatter).toEqual({
      name: 'nano-banana-parallax',
      description:
        "Builds scroll-driven 4K multi-plane 2.5D parallax storytelling websites using Gemini Nano Banana 3's native transparency and Playwright contrast QA. Use when creating an immersive scroll-driven 2.5D microsite or layered visual story.",
      license: 'Apache-2.0',
    });
    expect(local.entryText).not.toContain('metadata:');
    expect(local.entryText).toContain('description: >-\n  Builds scroll-driven 4K');
    expect(parseSkillFrontmatter(local.entryText)).toEqual(local.frontmatter);

    const litStrip = '---\nname: lit\ndescription: |-\n  Line one\n\n  Line two\n---\n';
    expect(parseSkillFrontmatter(litStrip).description).toBe('Line one\n\nLine two');
    expect(parseLocalSkillEntry(litStrip).entryText).toBe(litStrip);

    const foldedClip = '---\nname: fc\ndescription: >\n  Line one\n\n  Line two\n    Indented\n---\n';
    expect(parseSkillFrontmatter(foldedClip).description).toBe('Line one\nLine two\n  Indented\n');

    const litClip = '---\nname: lc\ndescription: |\n  Line one\n  Line two\n---\n';
    expect(parseSkillFrontmatter(litClip).description).toBe('Line one\nLine two\n');

    const foldedKeep = '---\nname: fk\ndescription: >+\n  Line one\n\n  Line two\n\n---\n';
    expect(parseSkillFrontmatter(foldedKeep).description).toBe('Line one\nLine two\n\n');
  });

  it.each([
    ['empty block scalar', '---\nname: a\ndescription: >-\n---\n'],
    ['tab indentation', '---\nname: a\ndescription: >-\n\tTabbed\n---\n'],
    ['shallow indentation', '---\nname: a\ndescription: >-\n    Deep\n  Shallow\n---\n'],
    ['block scalar on name', '---\nname: >-\n  bad\ndescription: ok\n---\n'],
    ['anchor on header', '---\nname: a\ndescription: >- &anchor\n  text\n---\n'],
    ['embedded carriage return', '---\nname: a\ndescription: >-\n  ok\n  bad\rchar\n---\n'],
  ])('refuses invalid block scalar (%s)', (_label, text) => {
    expect(() => parseSkillFrontmatter(text)).toThrowError(
      expect.objectContaining({ code: 'skill_pack_frontmatter_invalid' }),
    );
  });
});
