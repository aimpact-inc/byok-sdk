import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

// These components carry licenses separate from their crate's top-level declaration.
const COMPONENTS = new Map([
  ['cfg_aliases', [['tectonic_cfg_support', ['NOTICES.md']]]],
  ['nsh-base', [['KaTeX fonts', ['fonts/katex.LICENSE.txt']]]],
  ['nsh-design', [
    ['Lucide icons', ['src/generated/LICENSE-Lucide.txt']],
    ['Inter font', ['src/generated/LICENSE-Inter.txt']],
    ['JetBrains Mono font', ['src/generated/LICENSE-JetBrainsMono.txt']],
  ]],
  ['onig_sys', [['Oniguruma', ['oniguruma/COPYING']]]],
  ['quickjs-jit-sys', [['QuickJS', ['quickjs/LICENSE']]]],
  ['regex-syntax', [['Unicode regex tables', ['src/unicode_tables/LICENSE-UNICODE']]]],
  ['ring', [['once_cell', ['src/polyfill/once_cell/LICENSE-MIT', 'src/polyfill/once_cell/LICENSE-APACHE']],
    ['Fiat Cryptography', ['third_party/fiat/LICENSE']]]],
  ['tracing-core', [['spin', ['src/spin/LICENSE']]]],
  ['zstd-sys', [['Zstandard', ['zstd/LICENSE', 'zstd/COPYING']]]],
]);

// bat/NOTICE at two-face 0.4.5's pinned bat submodule, 25f4f96ea3afb6fe44552f3b38ed8b1540ffa1b3.
const BAT_NOTICE = `Copyright (c) 2018-2021 bat-developers (https://github.com/sharkdp/bat).

bat is made available under the terms of either the MIT License or the Apache
License 2.0, at your option.

See the LICENSE-APACHE and LICENSE-MIT files for license details.`;

function requiredText(dir, file) {
  const fullPath = path.join(dir, file);
  const text = readFileSync(fullPath, 'utf8').trim();
  assert.ok(text, `Third-party notices: empty required text ${fullPath}`);
  return { file, text };
}

function syntaxAcknowledgements(crate) {
  assert.equal(crate.version, '0.4.5', 'Two-face version changed. Review its acknowledgement format and bat NOTICE');
  const file = 'generated/acknowledgements_full.bin';
  // two-face publishes its source acknowledgements as syntect's deflated bincode dump.
  // The 0.4.5 format is two vectors of (u32 license kind, UTF-8 notice, UTF-8 path).
  const data = inflateSync(readFileSync(path.join(crate.where, file)), { maxOutputLength: 1024 * 1024 });
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let offset = 0;
  function length() {
    const size = Number(data.readBigUInt64LE(offset));
    offset += 8;
    return size;
  }
  function string() {
    const size = length();
    assert.ok(size > 0 && size <= data.length - offset, `Invalid two-face acknowledgement string in ${file}`);
    const text = utf8.decode(data.subarray(offset, offset + size)).trim();
    assert.ok(text, `Empty two-face acknowledgement string in ${file}`);
    offset += size;
    return text;
  }
  function group() {
    const count = length();
    assert.ok(count > 0 && count <= Math.floor((data.length - offset) / 20), `Invalid two-face acknowledgement count in ${file}`);
    return Array.from({ length: count }, () => {
      assert.ok(data.readUInt32LE(offset) <= 7, `Unknown two-face license kind in ${file}`);
      offset += 4;
      const text = string();
      return `--- ${string()} ---\n${text}`;
    });
  }
  const syntaxes = group();
  const themes = group();
  assert.equal(offset, data.length, `Unexpected trailing two-face acknowledgement data in ${file}`);
  return [
    { file, text: ['Syntaxes', ...syntaxes, 'Themes', ...themes].join('\n\n') },
    { file: 'bat/NOTICE (25f4f96ea3afb6fe44552f3b38ed8b1540ffa1b3)', text: BAT_NOTICE },
  ];
}

/** Inventory and read the embedded notices before any release artifact is assembled. */
export function embeddedRustNotices(crates) {
  return crates.flatMap(crate => {
    const owner = `${crate.name}@${crate.version}`;
    if (crate.name === 'two-face') return [{ owner, component: 'Two-face syntaxes and themes', files: syntaxAcknowledgements(crate) }];
    return (COMPONENTS.get(crate.name) ?? []).map(([component, sources]) => ({
      owner, component, files: sources.map(file => requiredText(crate.where, file)),
    }));
  });
}

// Pure-TSX NSH packages that embed third-party asset notices outside top-level LICENSE/NOTICE.
const NSH_PACKAGE_COMPONENTS = new Map([
  ['nsh-design', [['Lucide icons', ['src/generated/LICENSE-Lucide.txt']]]],
]);

export function embeddedNshPackageNotices(nshPackages) {
  return nshPackages.flatMap(pkg => {
    const owner = `${pkg.name}@${pkg.version}`;
    return (NSH_PACKAGE_COMPONENTS.get(pkg.name) ?? []).map(([component, sources]) => ({
      owner, component, files: sources.map(file => requiredText(pkg.where, file)),
    }));
  });
}
