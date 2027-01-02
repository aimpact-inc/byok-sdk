import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { appImageRuntimeNotice, checkAppImageRuntimeNotice, checkNshTsxLicenses, checkRustLicenses, licenseInventory, licenseReport,
  nshTsxPackageInventory, permissive, rustLicenseInventory, rustPermissive } from './license-gate.mjs';
import { buildHostExecutable, nodeLicenseFile } from './bundle-host.mjs';
import { REVIEWED_EMBEDDED_PACKAGES } from './embedded-packages.mjs';
import { noticesText } from './notices.mjs';
import { embeddedNshPackageNotices, embeddedRustNotices } from './rust-embedded-notices.mjs';

const { afterEach, describe, it } = await (process.env.VITEST ? import('vitest') : import('node:test'));
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function write(root, file, content) {
  const dest = path.join(root, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  return dest;
}

describe('license gate', () => {
  it('requires the reviewed static runtime source revision and complete notices', () => {
    const notice = readFileSync(appImageRuntimeNotice, 'utf8').trim();
    const [, revision] = notice.match(/^AppImage Type 2 runtime revision: ([a-f0-9]{40})\n/);
    assert.ok(notice.includes(`https://github.com/AppImage/type2-runtime/tree/${revision}`));
    assert.match(notice, /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/);
    assert.match(notice, /For Zstandard software/);
    assert.match(notice, /Jean-loup Gailly and Mark Adler/);
    checkAppImageRuntimeNotice(notice);
    assert.throws(() => checkAppImageRuntimeNotice(notice.replace('For Zstandard software', '')),
      /must match the reviewed sources and complete license texts/);
  });

  it('accepts an SPDX expression only when it grants a listed permissive license', () => {
    assert.deepEqual(['MIT', '(MIT OR GPL-3.0-only)', 'Apache-2.0 AND (BSD-3-Clause OR LGPL-2.1)', '0BSD', 'ISC', 'BlueOak-1.0.0', 'Unlicense'].map(permissive),
      [true, true, true, true, true, true, true]);
    assert.deepEqual(['MIT AND GPL-3.0-only', 'LGPL-2.1', 'Apache-2.0 WITH LLVM-exception', '(MIT', 'MIT OR )', 'SEE LICENSE IN LICENSE', undefined, { type: 'MIT' }].map(permissive),
      [false, false, false, false, false, false, false, false]);
  });

  it('refuses every GPL-family license, AGPL included (ADR-058 D9)', () => {
    const copyleft = ['AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'GPL-2.0-only', 'GPL-3.0-or-later', 'LGPL-3.0-only',
      'MIT AND AGPL-3.0-only', '(Apache-2.0 AND AGPL-3.0-only)'];
    assert.deepEqual(copyleft.map(permissive), copyleft.map(() => false));
    assert.deepEqual(copyleft.map(rustPermissive), copyleft.map(() => false));
  });

  it('inventories bundled owners, manifests and copied packages, refuses what is not permissive, and fails on an unreviewed copied file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-license-gate-'));
    roots.push(root);
    write(root, 'package.json', { name: 'app', version: '1.0.0', license: 'MIT' });
    write(root, 'src/main.ts', '');
    write(root, 'node_modules/lib/package.json', { name: 'lib', version: '2.0.0', license: 'ISC' });
    // A bare type marker inside a package belongs to that package.
    write(root, 'node_modules/lib/esm/package.json', { type: 'module' });
    write(root, 'node_modules/lib/esm/index.js', '');
    write(root, 'node_modules/shell/package.json', { name: 'shell', version: '5.0.0', license: 'MIT' });
    write(root, 'stage/host/pi/package.json', { name: 'pi', version: '3.0.0', license: 'MIT' });
    write(root, 'stage/host/pi/image.wasm', '');
    write(root, 'stage/host/pi/node_modules/copyleft/package.json', { name: 'copyleft', version: '4.0.0', license: 'GPL-3.0-only' });
    write(root, 'stage/host/host', '');
    write(root, 'node_modules/img/package.json', { name: 'img', version: '6.0.0', license: 'Apache-2.0' });
    const options = { root, metafiles: [{ inputs: { 'src/main.ts': {}, 'node_modules/lib/esm/index.js': {}, '(disabled):fs': {} } }],
      manifests: [path.join(root, 'node_modules/shell/package.json')], copiedRoots: [path.join(root, 'stage/host')],
      unpackaged: { 'stage/host/host': { provenance: 'the Host' }, 'stage/host/pi/image.wasm': { provenance: 'from img', source: path.join(root, 'node_modules/img/package.json') } } };

    const inventory = licenseInventory(options);
    assert.deepEqual(inventory.packages.map(entry => `${entry.name}@${entry.version} ${entry.license} ${entry.where}`), [
      'app@1.0.0 MIT .', 'copyleft@4.0.0 GPL-3.0-only stage/host/pi/node_modules/copyleft', 'img@6.0.0 Apache-2.0 node_modules/img',
      'lib@2.0.0 ISC node_modules/lib', 'pi@3.0.0 MIT stage/host/pi', 'shell@5.0.0 MIT node_modules/shell',
    ]);
    assert.deepEqual(inventory.reviewed.map(entry => `${entry.file} ${entry.package}`).sort(), ['stage/host/host undefined', 'stage/host/pi/image.wasm img@6.0.0']);
    assert.deepEqual(licenseReport(inventory).refused.map(entry => entry.name), ['copyleft']);
    write(root, 'stage/host/native/addon.node', '');
    assert.throws(() => licenseInventory(options), /stage\/host\/native\/addon.node ships in no package/);
  });

  it('admits the AGPL workspace without admitting installed copies or embedded dependencies', () => {
    const sdk = { name: '@byok-sdk/host', license: 'AGPL-3.0-only', where: '../../packages/host' };
    const installed = { ...sdk, where: 'node_modules/@byok-sdk/host' };
    const embedded = { ...sdk, embeddedIn: 'other@1' };
    const app = { ...sdk, name: '@byok-sdk/example-desktop-bot-app', where: '.' };
    assert.deepEqual(licenseReport({ packages: [app, sdk, installed, embedded], reviewed: [] }).refused, [installed, embedded]);
    const shell = { name: 'byok-shell', source: null, license: sdk.license, licenseFile: path.resolve(import.meta.dirname, '../../../../LICENSE') };
    checkRustLicenses([shell]);
    assert.throws(() => checkRustLicenses([{ ...shell, source: 'registry' }]), /refused Rust crates/);
  });

  it('lists each package that an input embeds, without a version, and fails when its license is not installed', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-embedded-')));
    roots.push(root);
    write(root, 'node_modules/glob/package.json', { name: 'glob', version: '3.0.0', license: 'ISC' });
    write(root, 'node_modules/glob/LICENSE', 'Glob license');
    write(root, 'node_modules/glob/index.min.js', '');
    // A Windows build writes backslashes, and only a folder with exactly the name node_modules holds packages.
    const sources = ['../src/index.ts', null, '../src/not_node_modules/own/index.ts', '../node_modules/braces/src/index.ts',
      '..\\node_modules\\.store\\@scope+match@1.0.0\\node_modules\\@scope\\match\\a.js', '../node_modules/.store/braces@1.0.0/node_modules/braces/src/b.ts'];
    const map = content => write(root, 'node_modules/glob/index.min.js.map', content);
    map({ sources });
    // The installed version is not the embedded one, so neither the inventory nor the notices may name it.
    write(root, 'node_modules/braces/package.json', { name: 'braces', version: '9.9.9', license: 'MIT' });
    write(root, 'node_modules/braces/LICENSE', 'Braces license');
    write(root, 'node_modules/@scope/match/package.json', { name: '@scope/match', version: '9.9.9', license: 'GPL-3.0-only' });
    write(root, 'node_modules/@scope/match/LICENSE', 'Match license');
    const inventory = () => licenseInventory({ root, metafiles: [{ inputs: { 'node_modules/glob/index.min.js': {} } }], manifests: [], copiedRoots: [], unpackaged: {} });
    const { packages, reviewed } = inventory();
    assert.deepEqual(packages.map(({ name, version, embeddedIn }) => ({ name, version, embeddedIn })), [
      { name: '@scope/match', version: undefined, embeddedIn: 'glob@3.0.0' }, { name: 'braces', version: undefined, embeddedIn: 'glob@3.0.0' },
      { name: 'glob', version: '3.0.0', embeddedIn: undefined }]);
    assert.deepEqual(licenseReport({ packages, reviewed }).refused.map(entry => entry.name), ['@scope/match']);
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node license') };
    const text = noticesText({ root, packages, node, firstParty: [], nsh: { crates: [], systemLibraries: [], embedded: [] } });
    assert.match(text, /\nbraces \(embedded in glob@3\.0\.0\)\nLicense: MIT\n[^=]*=+\n--- LICENSE ---\nBraces license\n/);
    assert.ok(!text.includes('9.9.9'));
    map({ sections: sources.map((source, line) => ({ offset: { line, column: 0 }, map: { sources: [source] } })) });
    assert.deepEqual(inventory().packages, packages);
    map({ sections: [{ offset: { line: 0, column: 0 }, url: 'other.map' }] });
    assert.throws(inventory, /License gate: .*index\.min\.js\.map lists no sources/);
    map({ sources: ['../node_modules'] });
    assert.throws(inventory, /License gate: .*index\.min\.js\.map names no package in "\.\.\/node_modules"/);
    // Node has a module of this name too, which is not the package.
    map({ sources: ['../node_modules/events/events.js'] });
    assert.throws(inventory, /License gate: events is not resolvable from .*index\.min\.js/);
    map({ sources });
    // Without a license file the text is the held one, not that of the installed package.
    rmSync(path.join(root, 'node_modules/braces/LICENSE'));
    const [, held] = noticesText({ root, packages, node, firstParty: [], nsh: { crates: [], systemLibraries: [], embedded: [] } }).split('\nbraces (embedded in glob@3.0.0)\n');
    assert.match(held, /^License: MIT\nThe declared license is that of the installed package; [^=]*=+\n--- MIT \(the package publishes no license file; standard text\) ---/);
    rmSync(path.join(root, 'node_modules/braces'), { recursive: true });
    assert.throws(inventory, /braces is not resolvable from .*index\.min\.js/);
  });

  it('lists what a review found in a package without a source map, and fails when the version of that package changes', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-reviewed-')));
    roots.push(root);
    const { version } = REVIEWED_EMBEDDED_PACKAGES.get('undici');
    const undici = changed => write(root, 'stage/host/undici/package.json', { name: 'undici', version: changed, license: 'MIT' });
    undici(version);
    write(root, 'stage/host/undici/LICENSE', 'Undici license');
    write(root, 'stage/host/undici/lib/milo/LICENSE.md', 'Milo license');
    write(root, 'stage/host/undici/lib/web/fetch/LICENSE', 'Fetch license');
    const inventory = () => licenseInventory({ root, metafiles: [], manifests: [], copiedRoots: [path.join(root, 'stage/host')], unpackaged: {} });
    const { packages, reviewed } = inventory();
    assert.deepEqual(licenseReport({ packages, reviewed }).refused, []);
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node license') };
    const notices = () => noticesText({ root, packages, node, firstParty: [], nsh: { crates: [], systemLibraries: [], embedded: [] } });
    const text = notices();
    assert.ok(text.includes(`\nllhttp@9.3.1 (embedded in undici@${version})\nLicense: MIT\n${'='.repeat(80)}\n--- llhttp ---\nThis software is licensed under the MIT License.\n\nCopyright Fedor Indutny, 2018.\n`));
    assert.ok(text.includes(`\nmilo@0.9.0 (embedded in undici@${version})\nLicense: ISC\n${'='.repeat(80)}\n--- LICENSE.md ---\nMilo license\n`));
    rmSync(path.join(root, 'stage/host/undici/lib/milo/LICENSE.md'));
    assert.throws(notices, /ENOENT.*milo/);
    undici(`${version}-changed`);
    assert.throws(inventory, /what undici@\S+-changed embeds is not reviewed/);
  });

  it('applies the review to a package that only a source map names, and fails when the review holds for one version', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-reviewed-map-')));
    roots.push(root);
    write(root, 'node_modules/glob/package.json', { name: 'glob', version: '3.0.0', license: 'ISC' });
    write(root, 'node_modules/glob/index.min.js', '');
    const { version } = REVIEWED_EMBEDDED_PACKAGES.get('unpdf');
    write(root, 'node_modules/unpdf/package.json', { name: 'unpdf', version, license: 'MIT' });
    write(root, 'node_modules/@byok-sdk/worker/package.json', { name: '@byok-sdk/worker', version: '9.9.9', license: 'MIT' });
    const inventory = name => {
      write(root, 'node_modules/glob/index.min.js.map', { sources: [`../node_modules/${name}/dist/index.js`] });
      return licenseInventory({ root, metafiles: [{ inputs: { 'node_modules/glob/index.min.js': {} } }], manifests: [], copiedRoots: [], unpackaged: {} });
    };
    // The installed version is the reviewed one, but the embedded one is unknown.
    assert.throws(() => inventory('unpdf'), /License gate: .*index\.min\.js\.map names unpdf without its version, and embedded-packages\.mjs has a review of unpdf@\S+ only/);
    const todo = inventory('@byok-sdk/worker').packages.find(entry => entry.name === '@juicesharp/rpiv-todo');
    assert.deepEqual([todo.version, todo.embeddedIn, todo.where], ['2.15.0', 'glob@3.0.0', 'node_modules/@byok-sdk/worker']);
  });

  it('accepts only named, private workspace directories and checks their dependencies', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'byok-workspace-'));
    roots.push(dir);
    const root = path.join(dir, 'desktop');
    mkdirSync(root);
    const pkg = { name: '@app/tools', private: true, version: '0.0.0' };
    write(dir, 'tools/package.json', pkg);
    write(dir, 'tools/node_modules/lib/package.json', { name: 'lib', private: true, version: '1.0.0' });
    const metafiles = [{ inputs: { '../tools/index.ts': {}, '../tools/node_modules/lib/index.js': {} } }];
    const inventory = firstPartyPackages => licenseInventory({ root, metafiles, manifests: [], copiedRoots: [], firstPartyPackages });
    const config = { '@app/tools': '../tools' };
    const result = licenseReport(inventory(config));
    assert.match(result.table, /@app\/tools \| workspace \| first-party/);
    assert.deepEqual(result.refused.map(pkg => pkg.name), ['lib']);
    assert.equal(licenseReport(inventory({ '@app/tools': '../wrong' })).refused.length, 2);
    assert.throws(() => inventory({ ...config, lib: '../tools/node_modules/lib' }), /expected a private workspace/);
    write(dir, 'tools/package.json', { ...pkg, private: false });
    assert.throws(() => inventory(config), /expected a private workspace/);
    write(dir, 'tools/package.json', { ...pkg, license: 'GPL-3.0-only' });
    assert.throws(() => inventory(config), /expected a private workspace/);
  });

  it('embeds only selected Wasm files and gates each shipped binary on matching permissive crate notices', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-wasm-'));
    roots.push(root);
    const entry = write(root, 'main.js', "import bytes from './engine.wasm'; console.log(WebAssembly.validate(bytes));");
    const binary = write(root, 'engine.wasm', Buffer.from('0061736d01000000', 'hex'));
    const executable = path.join(root, 'host.cjs');
    const bundle = rustWasm => buildHostExecutable({ entry, format: 'cjs', executable, rustWasm });
    await assert.rejects(bundle([]), /No loader is configured/);
    await bundle([binary]);
    assert.equal(execFileSync(process.execPath, [executable], { encoding: 'utf8' }).trim(), 'true');
    write(root, 'package.json', { name: 'desktop', license: 'MIT' });
    const metafiles = [{ inputs: { 'engine.wasm': {} } }];
    const inventory = () => licenseInventory({ root, metafiles, manifests: [], copiedRoots: [] });
    const crate = { name: 'engine', version: '1.0.0', license: 'MIT' };
    write(root, 'crates.json', []);
    assert.throws(inventory, /no Rust crate inventory/);
    write(root, 'crates.json', [{ ...crate, license: 'GPL-3.0-only' }]);
    assert.throws(inventory, /refused Rust crates/);
    write(root, 'crates.json', [crate]);
    write(root, 'THIRD_PARTY_NOTICES.txt', 'Rust crate engine 1.0.0\nLicense: BSD\nLicense text');
    assert.throws(inventory, /no Wasm notice/);
    write(root, 'THIRD_PARTY_NOTICES.txt', 'Rust crate engine 1.0.0\r\nLicense: MIT\r\nLicense text');
    const [notice] = inventory().wasmNotices;
    assert.equal(notice.owner, 'desktop');
    assert.match(notice.files[0].text, /License text/);
  });

  it('writes package and mapped license files and NOTICE, holds MIT text, lists first-party files, and refuses missing license texts', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'byok-notices-'));
    roots.push(repo);
    const root = path.join(repo, 'app');
    const localLicenses = new Map([['.', write(repo, 'LICENSE', 'Repository Apache text')]]);
    const app = { name: 'app', version: '1.0.0', license: 'Apache-2.0' };
    write(root, 'package.json', app);
    write(root, 'a/package.json', { name: 'a', version: '1.0.0', license: 'Apache-2.0' });
    write(root, 'a/LICENSE', 'Apache text');
    write(root, 'a/NOTICE', 'a notice');
    write(root, 'b/package.json', { name: 'b', version: '2.0.0', license: 'MIT', author: 'B Author' });
    write(root, 'c/package.json', { name: 'c', version: '3.0.0', license: 'BlueOak-1.0.0' });
    const d = { name: 'd', version: '4.0.0', license: 'Apache-2.0' };
    write(root, 'd/package.json', d);
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node.js license and bundled licenses') };
    const packages = [{ ...app, where: '.' }, { name: 'a', version: '1.0.0', license: 'Apache-2.0', where: 'a' },
      { name: 'b', version: '2.0.0', license: 'MIT', where: 'b' }];

    const nsh = { crates: [], systemLibraries: [], embedded: [] };
    const options = { root, packages, node, firstParty: ['host'], nsh, localLicenses };
    const text = noticesText(options);
    assert.match(text, /\napp@1\.0\.0\nLicense: Apache-2\.0\n=+\n--- LICENSE ---\nRepository Apache text\n/);
    for (const fragment of ['\na@1.0.0\n', '--- LICENSE ---\nApache text', '--- NOTICE ---\na notice', '\nb@2.0.0\n',
      'Author (package.json): B Author', 'Permission is hereby granted, free of charge', '\nNode.js v24.0.0\n', 'Node.js license and bundled licenses']) {
      assert.ok(text.includes(fragment), fragment);
    }
    assert.match(text, /First-party files in resources\/host\/.*\n=+\nhost\n/);
    assert.throws(() => noticesText({ ...options, packages: [...packages, { name: 'c', version: '3.0.0', license: 'BlueOak-1.0.0', where: 'c' }] }),
      /c@3.0.0 "BlueOak-1.0.0"/);
    assert.throws(() => noticesText({ ...options, packages: [...packages, { ...d, where: 'd' }] }),
      /d@4\.0\.0 "Apache-2\.0"/);
  });

  it('takes Node’s LICENSE from the release layout of the real binary and refuses a missing or foreign one', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-node-license-'));
    roots.push(root);
    write(root, 'node-v24/bin/node', '');
    assert.throws(() => nodeLicenseFile(path.join(root, 'node-v24/bin/node')), /No LICENSE beside/);
    write(root, 'node-v24/LICENSE', 'MIT License');
    assert.throws(() => nodeLicenseFile(path.join(root, 'node-v24/bin/node')), /is not Node's LICENSE/);
    write(root, 'node-v24/LICENSE', 'Node.js is licensed for use as follows:\n...');
    symlinkSync(path.join(root, 'node-v24/bin/node'), path.join(root, 'node'));
    assert.equal(nodeLicenseFile(path.join(root, 'node')), realpathSync(path.join(root, 'node-v24/LICENSE')));
  });

  it('admits the joint Rust expressions while rejecting unsupported WITH, mixed slash syntax, and copyleft', () => {
    for (const license of ['Unicode-3.0', 'Zlib', '(MIT OR Apache-2.0) AND Unicode-3.0', 'MIT/Apache-2.0',
      'Apache-2.0 / MIT', 'MIT / Apache-2.0', 'Apache-2.0 WITH LLVM-exception', 'Apache-2.0 WITH LLVM-exception OR GPL-3.0-only']) {
      assert.ok(rustPermissive(license), license);
      assert.equal(permissive(license), false, license);
    }
    for (const license of ['MIT OR Apache-2.0 WITH invalid', 'MIT WITH LLVM-exception', 'MIT OR Apache-2.0 WITH',
      '(Apache-2.0) WITH LLVM-exception', 'MIT/Apache-2.0 OR MIT', '(MIT/Apache-2.0)', 'MIT//Apache-2.0',
      'MIT /\tApache-2.0', 'MIT\n/Apache-2.0', 'MIT  / Apache-2.0', 'CDLA-Permissive-2.0', 'CC0-1.0',
      'MIT AND GPL-3.0-only', 'LGPL-2.1-or-later', 'MIT OR', null]) {
      assert.equal(rustPermissive(license), false, String(license));
    }
  });

  it('requires the exact crates.io trust-anchor tuple and verified license bytes', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-trust-license-'));
    roots.push(root);
    write(root, 'LICENSE', 'Unverified CDLA-Permissive-2.0 text');
    const crate = { name: 'webpki-roots', version: '1.0.12', source: 'registry+https://github.com/rust-lang/crates.io-index',
      license: 'CDLA-Permissive-2.0', where: root };
    assert.throws(() => checkRustLicenses([crate]), /unverified CDLA-Permissive-2.0 text/);
    for (const different of [{ name: 'webpki-root-certs' }, { version: '1.0.13' }, { source: 'registry+https://example.test' }]) {
      assert.throws(() => checkRustLicenses([{ ...crate, ...different }]), /refused Rust crates/);
    }
  });

  it('joins only built IDs to locked crate metadata and publishes source notices for accepted crates', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-rust-license-'));
    roots.push(root);
    const runnerManifest = write(root, 'runner/Cargo.toml', '');
    const pkg = (name, license, dir, extra = {}) => ({ id: name, name, license, version: '1.0.0', source: 'registry+test', authors: [],
      manifest_path: write(root, `${dir}/Cargo.toml`, ''), ...extra });
    const metadata = { packages: [
      pkg('runner', null, 'runner', { source: null }),
      pkg('nsh-core', 'Apache-2.0', 'nsh/crates/nsh-core', { source: 'git+https://github.com/longbridge/nsh?rev=test#test' }),
      pkg('unicode', 'Unicode-3.0', 'unicode'),
      pkg('taffy', 'MIT', 'taffy', { authors: ['Taffy Author'] }),
      pkg('denied', 'GPL-3.0-only', 'denied'),
      pkg('missing', 'Zlib', 'missing'),
    ] };
    write(root, 'nsh/LICENSE-APACHE', 'NSH license text');
    write(root, 'unicode/COPYING', 'Unicode license text');
    const allowed = ['runner', 'nsh-core', 'unicode', 'taffy'];
    const inventory = ids => rustLicenseInventory({ metadata, artifactIds: ids, runnerManifest });
    const crates = inventory(allowed);
    checkRustLicenses(crates);
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node license') };
    const notices = crates => noticesText({ root, packages: [], node, firstParty: [], nsh: { crates, systemLibraries: [], embedded: [] } });
    assert.match(notices(crates), /NSH license text[\s\S]*Taffy Author[\s\S]*Unicode license text/);
    assert.throws(() => checkRustLicenses(inventory([...allowed, 'denied'])), /denied@1.0.0 "GPL-3.0-only"/);
    assert.throws(() => inventory([...allowed, 'foreign']), /absent from locked metadata: foreign/);
    assert.throws(() => notices(inventory([...allowed, 'missing'])), /no source license text for Rust crate missing/);
  });

  it('includes the WebView2 workspace LICENSE only for reviewed registry revisions', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-webview2-'));
    roots.push(root);
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node license') };
    const crate = { name: 'webview2-com', version: '0.39.1', license: 'MIT', authors: [], where: root,
      repository: 'https://github.com/wravery/webview2-rs', source: 'registry+https://github.com/rust-lang/crates.io-index' };
    const render = entry => noticesText({ root, packages: [], node, firstParty: [],
      nsh: { crates: [entry], systemLibraries: [], embedded: [] } });
    const revision = sha1 => write(root, '.cargo_vcs_info.json', JSON.stringify({ git: { sha1 } }));
    revision('edc2caf886175ccaebe86078c9cfe1ae2a187328');
    assert.ok(render(crate).includes('Copyright (c) 2021 Bill Avery'));
    assert.ok(render({ ...crate, name: 'webview2-com-sys' }).includes('Permission is hereby granted'));
    revision('dffa41a8a46d3f5565eefbff2de57d38d399f158');
    assert.ok(render({ ...crate, name: 'webview2-com-macros', version: '0.8.1' }).includes('Copyright (c) 2021 Bill Avery'));
    assert.throws(() => render({ ...crate, source: 'registry+https://example.test' }), /no source license text/);
    revision('0'.repeat(40));
    assert.throws(() => render(crate), /no source license text/);
  });

  it('uses the source license of an NSH-retargeted crate with matching Cargo targets', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-retargeted-notices-')));
    roots.push(root);
    const runnerManifest = write(root, 'rust/macos-app/Cargo.toml', '');
    const manifest = write(root, 'fin-ui/Cargo.toml', '');
    const target = { src_path: write(root, 'fin-ui/src/lib.rs', '') };
    write(root, 'fin-ui/LICENSE', 'Finance module license');
    const generated = write(root, 'rust/app-crates/fin-ui/Cargo.toml', '');
    write(root, 'rust/app-crates/fin-ui/nsh-source-dir', path.dirname(manifest));
    const pkg = { id: 'fin-ui', name: 'fin-ui', version: '0.1.0', source: null,
      manifest_path: generated, targets: [target], authors: [] };
    const original = { ...pkg, manifest_path: manifest, license: 'MIT' };
    const inventory = sourcePkg => rustLicenseInventory({
      metadata: { packages: [{ id: 'runner', source: null, manifest_path: runnerManifest }, pkg] },
      artifactIds: ['runner', pkg.id], runnerManifest,
      readOrigin: file => {
        assert.equal(file, manifest);
        return { packages: [sourcePkg] };
      },
    });
    const crates = inventory(original);
    checkRustLicenses(crates);
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node license') };
    assert.match(noticesText({ root, packages: [], node, firstParty: [], nsh: { crates, systemLibraries: [], embedded: [] } }),
      /Finance module license/);
    assert.throws(() => inventory({ ...original, targets: [] }), /does not match its source package/);
  });

  it('ships embedded crate notices, Cargo attribution variants, and fails closed if required text disappears', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-embedded-notices-'));
    roots.push(root);
    const sources = {
      cfg_aliases: ['NOTICES.md'],
      'nsh-base': ['fonts/katex.LICENSE.txt'],
      'nsh-design': [
        'src/generated/LICENSE-Lucide.txt',
        'src/generated/LICENSE-Inter.txt',
        'src/generated/LICENSE-JetBrainsMono.txt',
      ],
      onig_sys: ['oniguruma/COPYING'],
      'quickjs-jit-sys': ['quickjs/LICENSE'],
      'regex-syntax': ['src/unicode_tables/LICENSE-UNICODE'],
      ring: ['src/polyfill/once_cell/LICENSE-MIT', 'src/polyfill/once_cell/LICENSE-APACHE', 'third_party/fiat/LICENSE'],
      'tracing-core': ['src/spin/LICENSE'],
      'zstd-sys': ['zstd/LICENSE', 'zstd/COPYING'],
    };
    const crates = Object.entries(sources).map(([name, files]) => {
      write(root, `${name}/LICENSE-MIT`, 'Crate license');
      for (const file of files) write(root, `${name}/${file}`, `Required source text for ${file}`);
      return { name, version: '1.0.0', license: 'MIT', where: path.join(root, name), authors: [] };
    });
    write(root, 'nsh-base/NOTICES.md', 'Plural notice');
    write(root, 'nsh-base/COPYRIGHTS.txt', 'Copyright attribution');
    const node = { version: 'v24.0.0', licenseFile: write(root, 'node/LICENSE', 'Node license') };
    const embedded = embeddedRustNotices(crates);
    assert.deepEqual(embedded.flatMap(({ files }) => files.map(({ file }) => file)), Object.values(sources).flat());
    const text = noticesText({ root, packages: [], node, firstParty: [], nsh: { crates, systemLibraries: [], embedded } });
    for (const source of Object.values(sources).flat()) assert.ok(text.includes(`Required source text for ${source}`));
    assert.equal(text.split('Required source text for NOTICES.md').length, 2);
    assert.match(text, /Plural notice/);
    assert.match(text, /Copyright attribution/);
    write(root, 'ring/third_party/fiat/LICENSE', ' ');
    assert.throws(() => embeddedRustNotices(crates), /empty required text.*fiat/);
    rmSync(path.join(root, 'ring/third_party/fiat/LICENSE'));
    assert.throws(() => embeddedRustNotices(crates), /ENOENT.*fiat/);
  });

  it('extracts the syntax and theme acknowledgements from the published two-face format and requires both groups', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-two-face-notices-'));
    roots.push(root);
    const integer = value => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64LE(BigInt(value));
      return bytes;
    };
    const string = value => Buffer.concat([integer(Buffer.byteLength(value)), Buffer.from(value)]);
    const group = (text, file) => [integer(1), Buffer.from([1, 0, 0, 0]), string(text), string(file)];
    const syntax = group('Syntax copyright and license', 'syntaxes/Example/LICENSE');
    const theme = group('Theme copyright and license', 'themes/Example/LICENSE');
    const name = 'generated/acknowledgements_full.bin';
    write(root, name, deflateSync(Buffer.concat([...syntax, ...theme])));
    const crate = { name: 'two-face', version: '0.4.5', where: root };
    const [{ files }] = embeddedRustNotices([crate]);
    assert.match(files[0].text, /syntaxes\/Example\/LICENSE.*\nSyntax copyright and license/);
    assert.match(files[0].text, /themes\/Example\/LICENSE.*\nTheme copyright and license/);
    assert.match(files[1].text, /2018-2021 bat-developers/);
    write(root, name, deflateSync(Buffer.concat([...syntax, integer(0)])));
    assert.throws(() => embeddedRustNotices([crate]), /Invalid two-face acknowledgement count/);
  });

  it('inventories pure-TSX nsh.lock packages and emits their LICENSE, NOTICE and Lucide notices', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'byok-nsh-tsx-notices-'));
    roots.push(root);
    const nshmsRoot = path.join(root, 'nshms');
    const designDir = path.join(nshmsRoot, 'github.com/aimpact-inc/nsh-design/0.3.2');
    // Both packages also ship a Cargo.toml for crates.io; the lock's `module` alone marks a Rust nshm.
    write(designDir, 'Cargo.toml', '[package]\nname = "nsh-design"\n');
    write(designDir, 'LICENSE', 'Apache License 2.0 text');
    write(designDir, 'LICENSE-MIT-repo-harness', 'MIT repo-harness license text');
    write(designDir, 'NOTICE', 'NSH Design notice text');
    write(designDir, 'src/generated/LICENSE-Lucide.txt', 'ISC Lucide icon license text');
    const genUiDir = path.join(nshmsRoot, 'github.com/aimpact-inc/gen-ui/0.2.0');
    write(genUiDir, 'package.json', { name: 'nsh-gen-ui', private: true, license: 'Apache-2.0' });
    write(genUiDir, 'LICENSE', 'Gen UI Apache 2.0 text');
    write(genUiDir, 'NOTICE', 'Gen UI notice text');
    const devUiDir = path.join(nshmsRoot, 'github.com/aimpact-inc/nsh-dev-ui/64ddf72aa06f');
    write(devUiDir, 'Cargo.toml', '[package]\nname = "dev-ui"\nlicense = "Apache-2.0"\n');
    write(devUiDir, 'LICENSE', 'Dev UI Apache 2.0 text');
    const lockPath = write(root, 'nsh.lock', {
      version: 2,
      packages: [
        { name: 'byok-nsh-adapter', version: '0.1.0', path: 'ext/byok-nsh-adapter', module: 'byok-nsh-adapter' },
        { name: 'dev-ui', version: '0.8.0', source: 'git+https://github.com/aimpact-inc/nsh-dev-ui?rev=64ddf72aa06fa8a4dafc0da7544cc36103bb9a30', commit: '64ddf72aa06fa8a4dafc0da7544cc36103bb9a30', dir: 'github.com/aimpact-inc/nsh-dev-ui/64ddf72aa06f' },
        { name: 'nsh-design', version: '0.3.2', source: 'git+https://github.com/aimpact-inc/nsh-design?tag=v0.3.2', commit: 'def', dir: 'github.com/aimpact-inc/nsh-design/0.3.2' },
        { name: 'nsh-gen-ui', version: '0.2.0', source: 'git+https://github.com/aimpact-inc/gen-ui?tag=v0.2.0', commit: 'abc', dir: 'github.com/aimpact-inc/gen-ui/0.2.0' },
      ],
    });
    const nshPackages = nshTsxPackageInventory({ lockPath, nshmsRoot });
    assert.deepEqual(nshPackages.map(pkg => `${pkg.name}@${pkg.version}`), ['dev-ui@0.8.0', 'nsh-design@0.3.2', 'nsh-gen-ui@0.2.0']);
    checkNshTsxLicenses(nshPackages);
    const nshEmbedded = embeddedNshPackageNotices(nshPackages);
    const text = noticesText({
      root, packages: [], node: { version: 'v24.22.3', licenseFile: write(root, 'NODE', 'Node license') }, firstParty: [],
      nsh: { crates: [], packages: nshPackages, systemLibraries: [], embedded: nshEmbedded },
    });
    assert.match(text, /NSH package dev-ui@0\.8\.0\nLicense: Apache-2\.0[\s\S]*Dev UI Apache 2\.0 text/);
    assert.match(text, /NSH package nsh-gen-ui@0\.2\.0\nLicense: Apache-2\.0[\s\S]*Gen UI Apache 2\.0 text[\s\S]*Gen UI notice text/);
    assert.match(text, /NSH package nsh-design@0\.3\.2\nLicense: Apache-2\.0 AND MIT AND ISC[\s\S]*Apache License 2\.0 text[\s\S]*MIT repo-harness license text[\s\S]*NSH Design notice text/);
    assert.match(text, /Embedded Lucide icons \(nsh-design@0\.3\.2\)[\s\S]*--- src\/generated\/LICENSE-Lucide\.txt ---\nISC Lucide icon license text/);

    assert.throws(() => checkNshTsxLicenses([{ name: 'bad-kit', version: '1.0.0', license: 'AGPL-3.0' }]), /refused NSH TSX packages: bad-kit@1\.0\.0/);
    assert.throws(() => checkNshTsxLicenses([{ name: 'unknown-kit', version: '1.0.0', license: null }]), /refused NSH TSX packages: unknown-kit@1\.0\.0/);
    rmSync(path.join(designDir, 'src/generated/LICENSE-Lucide.txt'));
    assert.throws(() => embeddedNshPackageNotices(nshPackages), /ENOENT.*LICENSE-Lucide\.txt/);
    rmSync(path.join(genUiDir, 'LICENSE'));
    assert.throws(() => noticesText({
      root, packages: [], node: { version: 'v24.22.3', licenseFile: path.join(root, 'NODE') }, firstParty: [],
      nsh: { crates: [], packages: [nshPackages[2]], systemLibraries: [], embedded: [] },
    }), /no source license text for NSH package nsh-gen-ui@0\.2\.0/);
  });

  it('routes hybrid Rust nsh-design, nsh-gen-ui and crates.io fin-ui through rustLicenseInventory and excludes them from nshTsxPackageInventory', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-hybrid-genui-license-')));
    roots.push(root);
    const nshmsRoot = path.join(root, 'nshms');
    const runnerManifest = write(root, 'rust/macos-app/Cargo.toml', '');
    const designDir = path.join(nshmsRoot, 'nsh-design/0.4.0');
    const designManifest = write(designDir, 'Cargo.toml', '[package]\nname = "nsh-design"\nversion = "0.4.0"\n');
    write(designDir, 'LICENSE', 'NSH Design Apache text');
    write(designDir, 'LICENSE-MIT-repo-harness', 'MIT repo-harness license text');
    write(designDir, 'NOTICE', 'NSH Design notice text');
    write(designDir, 'src/generated/LICENSE-Lucide.txt', 'ISC Lucide icon license text');
    write(designDir, 'src/generated/LICENSE-Inter.txt', 'OFL Inter font license text');
    write(designDir, 'src/generated/LICENSE-JetBrainsMono.txt', 'OFL JetBrains Mono license text');
    const finUiDir = path.join(nshmsRoot, 'fin-ui/0.5.0');
    const finUiManifest = write(finUiDir, 'Cargo.toml', '[package]\nname = "fin-ui"\nversion = "0.5.0"\n');
    write(finUiDir, 'LICENSE', 'Fin UI Apache 2.0 text');
    write(finUiDir, 'NOTICE', 'Fin UI notice text');
    const genUiRoot = path.join(nshmsRoot, 'nsh-gen-ui/0.5.1');
    const nshGenUiManifest = write(genUiRoot, 'Cargo.toml', '[package]\nname = "nsh-gen-ui"\nversion = "0.5.1"\n');
    write(genUiRoot, 'LICENSE', 'Gen UI root Apache 2.0 text');
    write(genUiRoot, 'NOTICE', 'Gen UI root notice text');
    const genUiNshManifest = write(root, 'cargo/gen-ui-nsh-0.5.1/Cargo.toml', '[package]\nname = "gen-ui-nsh"\nversion = "0.5.1"\n');
    write(root, 'cargo/gen-ui-nsh-0.5.1/LICENSE', 'Gen UI NSH Apache 2.0 text');
    write(root, 'cargo/gen-ui-nsh-0.5.1/NOTICE', 'Gen UI NSH notice text');
    const genUiCoreManifest = write(root, 'cargo/gen-ui-core-0.5.1/Cargo.toml', '[package]\nname = "gen-ui-core"\nversion = "0.5.1"\n');
    write(root, 'cargo/gen-ui-core-0.5.1/LICENSE', 'Gen UI Core Apache 2.0 text');
    write(root, 'cargo/gen-ui-core-0.5.1/NOTICE', 'Gen UI Core notice text');

    const lockPath = write(root, 'nsh.lock', {
      version: 2,
      packages: [
        { name: 'byok-nsh-adapter', version: '0.1.0', path: 'ext/byok-nsh-adapter', module: 'byok-nsh-adapter' },
        { name: 'fin-ui', version: '0.5.0', source: 'crates.io', dir: 'fin-ui/0.5.0', module: 'fin-ui' },
        { name: 'nsh-design', version: '0.4.0', source: 'crates.io', dir: 'nsh-design/0.4.0', module: 'nsh-design/native' },
        { name: 'nsh-gen-ui', version: '0.5.1', source: 'crates.io', dir: 'nsh-gen-ui/0.5.1', module: 'nsh-gen-ui/native' },
      ],
    });
    const tsxPackages = nshTsxPackageInventory({ lockPath, nshmsRoot });
    assert.deepEqual(tsxPackages, []);

    const metadata = {
      packages: [
        { id: 'runner', name: 'runner', version: '0.0.0', source: null, manifest_path: runnerManifest, authors: [] },
        { id: 'fin-ui', name: 'fin-ui', version: '0.5.0', source: null, license: 'Apache-2.0', manifest_path: finUiManifest, authors: [] },
        { id: 'nsh-design', name: 'nsh-design', version: '0.4.0', source: null, license: 'Apache-2.0', manifest_path: designManifest, authors: [] },
        { id: 'nsh-gen-ui', name: 'nsh-gen-ui', version: '0.5.1', source: null, license: 'Apache-2.0', manifest_path: nshGenUiManifest, authors: [] },
        { id: 'gen-ui-nsh', name: 'gen-ui-nsh', version: '0.5.1', source: null, license: 'Apache-2.0', manifest_path: genUiNshManifest, authors: [] },
        { id: 'gen-ui-core', name: 'gen-ui-core', version: '0.5.1', source: null, license: 'Apache-2.0', manifest_path: genUiCoreManifest, authors: [] },
      ],
    };
    const crates = rustLicenseInventory({
      metadata,
      artifactIds: ['runner', 'fin-ui', 'nsh-design', 'nsh-gen-ui', 'gen-ui-nsh', 'gen-ui-core'],
      runnerManifest,
    });
    checkRustLicenses(crates);
    const embedded = embeddedRustNotices(crates);
    const text = noticesText({
      root,
      packages: [],
      node: { version: 'v24.22.3', licenseFile: write(root, 'NODE', 'Node license') },
      firstParty: [],
      nsh: { crates, packages: tsxPackages, systemLibraries: [], embedded },
    });
    assert.match(text, /Rust crate fin-ui@0\.5\.0\nLicense: Apache-2\.0[\s\S]*Fin UI Apache 2\.0 text[\s\S]*Fin UI notice text/);
    assert.match(text, /Rust crate nsh-design@0\.4\.0\nLicense: Apache-2\.0[\s\S]*NSH Design Apache text[\s\S]*--- LICENSE-MIT-repo-harness ---\nMIT repo-harness license text[\s\S]*NSH Design notice text/);
    assert.match(text, /Embedded Lucide icons \(nsh-design@0\.4\.0\)[\s\S]*--- src\/generated\/LICENSE-Lucide\.txt ---\nISC Lucide icon license text/);
    assert.match(text, /Embedded Inter font \(nsh-design@0\.4\.0\)[\s\S]*--- src\/generated\/LICENSE-Inter\.txt ---\nOFL Inter font license text/);
    assert.match(text, /Embedded JetBrains Mono font \(nsh-design@0\.4\.0\)[\s\S]*--- src\/generated\/LICENSE-JetBrainsMono\.txt ---\nOFL JetBrains Mono license text/);
    assert.match(text, /Rust crate gen-ui-core@0\.5\.1\nLicense: Apache-2\.0[\s\S]*Gen UI Core Apache 2\.0 text[\s\S]*Gen UI Core notice text/);
    assert.match(text, /Rust crate gen-ui-nsh@0\.5\.1\nLicense: Apache-2\.0[\s\S]*Gen UI NSH Apache 2\.0 text[\s\S]*Gen UI NSH notice text/);
    assert.match(text, /Rust crate nsh-gen-ui@0\.5\.1\nLicense: Apache-2\.0[\s\S]*Gen UI root Apache 2\.0 text[\s\S]*Gen UI root notice text/);
  });
});
