// The third-party notices file of the packaged app (#1923), written from the
// license gate's inventory (license-gate.mjs): for each package its name,
// version, declared license, the text of each license file, and a NOTICE file
// when it has one. A package without a license file needs an explicit local
// license path or a declared license whose standard text this script holds.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { EMBEDDED_LICENSE_TEXTS } from './embedded-license-texts.mjs';
import { RUST_LICENSE_TEXTS } from './rust-license-texts.mjs';

/** The file name in the app's resources directory. */
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';


const RULE = '='.repeat(80);
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:[.-].*)?$/i;
const NOTICE_FILE = /^notice(?:\..*)?$/i;
const RUST_LICENSE_FILE = /^(?:licen[cs]e|copying)(?:[._-].*)?$/i;
const RUST_ATTRIBUTION_FILE = /^(?:notices?(?:[._-].*)?|copyright.*)$/i;

// Standard texts (opensource.org) for the declared licenses of packages that publish no license file.
const HELD_TEXTS = {
  MIT: `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
  ISC: `Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`,
};

/** The heading line of a package's section; package-smoke.mjs looks for it. */
export const noticeHeading = entry => `${entry.name}${entry.version === undefined ? '' : `@${entry.version}`}${entry.embeddedIn ? ` (embedded in ${entry.embeddedIn})` : ''}`;

/** The heading line of the Host SEA's Node runtime section; package-smoke.mjs looks for it. */
export const nodeHeading = version => `Node.js ${version}`;

const RUST_MIT_TEXT = new Set([
  'taffy', 'wuff', 'rust-i18n-macro', 'rust-i18n-support',
  // The webkit6-rs crates (Linux webview, ADR-0073 D2) ship no license file; Cargo.toml declares MIT.
  'javascriptcore6', 'javascriptcore6-sys', 'webkit6', 'webkit6-sys',
]);
// These Cargo archives omit the workspace license. Bind the reviewed upstream text to the
// checkout revision recorded in each crates.io archive's .cargo_vcs_info.json.
const WORKSPACE_NOTICES = new Map([
  // The Windows webview2-com, -sys and -macros archives omit LICENSE (identical at both revisions).
  ['https://github.com/wravery/webview2-rs', ['webview2-rs.txt', ['edc2caf886175ccaebe86078c9cfe1ae2a187328',
    'dffa41a8a46d3f5565eefbff2de57d38d399f158']]],
  ['https://github.com/Nugine/simd', ['nugine-simd.txt', ['d74c030d9dc4f3cae02146d1f497ff62726ef09a']]],
  ['https://github.com/madsmtm/objc2', ['objc2.md', ['b4167b582b2f75f9a1be75495c41b765344fd03c',
    '8852b424193ca41602281b3d7540d7c8ed51e49a', 'd7d2fa23ceaa5e6096c923b081040e5d81b3b9df',
    '7b1abfd750a2cacaea71d6a56ecfb83cb7de560b', '8d214f5477365ffcbcbb7de058c86ed9a518efb7']]],
  ['https://github.com/longbridge/quickjs-jit', ['quickjs-jit.txt', [
    'fcb78cb24ec33fc4dc33aaab45edaed7a8874b5f',
  ]]],
  ['https://github.com/erweixin/RaTeX', ['ratex.txt', ['9085bdd60c67d5fa1efeb1f46e9b3dcebebf7e54']]],
  // LICENSE-APACHE at v0.11.0 (02c8f4fb) is byte-identical to the published crates' source.
  ['https://github.com/longbridge/nsh', ['longbridge-nsh.txt', [
    '02c8f4fbae450c705340178e1ce34e49a44961c8',
  ]]],
  // alloc-stdlib 0.3.0 omits the workspace LICENSE that alloc-no-stdlib ships.
  ['https://github.com/dropbox/rust-alloc-no-stdlib', ['rust-alloc-no-stdlib.txt', ['0a81fd6928ea3b33c8cd484aa4575d50ffb98012']]],
  // Transitive wgpu 30.0.2 workspace crates that omit their repository LICENSE files on crates.io.
  ['https://github.com/aclysma/profiling', ['profiling.txt', ['8271551172eb6fa4cba47369aedd93790c623df9']]],
  ['https://github.com/gfx-rs/rspirv', ['apache-2.0.txt', ['8afc3d0ac8e158128cd1410bb2e4b4c26ab11bb4']]],
  ['https://github.com/brendanzab/gl-rs/', ['apache-2.0.txt', [
    'ea503e8d5fb6d73c6030e6191ce738cd3bf3433e', 'f150967b1c44ae888e6676f93f639ebc82771bdc',
  ]]],
]);

function reviewedWorkspaceNotice(crate) {
  if (crate.source !== 'registry+https://github.com/rust-lang/crates.io-index') return [];
  const reviewed = WORKSPACE_NOTICES.get(crate.repository);
  if (!reviewed) return [];
  const [file, revisions] = reviewed;
  const vcs = JSON.parse(readFileSync(path.join(crate.where, '.cargo_vcs_info.json'), 'utf8'));
  if (!revisions.includes(vcs.git?.sha1)) return [];
  const rule = `--- ${file} (${crate.repository}, ${vcs.git.sha1}) ---`;
  const text = RUST_LICENSE_TEXTS[file];
  if (!text) throw new Error(`Third-party notices: missing reviewed Rust license text ${file}`);
  if (file === 'objc2.md') return [rule, text, `--- MIT standard text ---\nAuthor (workspace): Mads Marquart\n\n${HELD_TEXTS.MIT}`];
  return [rule, text];
}

function heldRustText(crate) {
  const oldMacCrate = crate.name === 'mac' && crate.version === '0.1.1' && crate.license === 'MIT/Apache-2.0'
    && crate.source === 'registry+https://github.com/rust-lang/crates.io-index';
  if ((oldMacCrate || (crate.license === 'MIT' && RUST_MIT_TEXT.has(crate.name))) && crate.authors.length > 0) {
    return [`--- MIT (standard text) ---\nAuthors (Cargo.toml): ${crate.authors.join(', ')}\n\n${HELD_TEXTS.MIT}`];
  }
  return reviewedWorkspaceNotice(crate);
}

function licenseText(file) {
  const text = readFileSync(file, 'utf8').trim();
  if (!text) throw new Error(`Third-party notices: empty license file ${file}`);
  return `--- ${path.basename(file)} ---\n${text}`;
}

function rustNotices(crate, embeddedPaths) {
  const dir = crate.where;
  const names = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const files = new Set(names.filter(name => RUST_LICENSE_FILE.test(name)).map(name => path.join(dir, name)));
  if (crate.licenseFile) files.add(path.resolve(dir, crate.licenseFile));
  // The pinned NSH git workspace gives these crates its Apache license.
  if (files.size === 0 && crate.source?.startsWith('git+https://github.com/longbridge/nsh?')
    && path.basename(path.dirname(dir)) === 'crates' && crate.license === 'Apache-2.0') {
    files.add(path.resolve(dir, '../..', 'LICENSE-APACHE'));
  }
  const licenses = files.size > 0 ? [...files].map(licenseText) : heldRustText(crate);
  if (licenses.length === 0) {
    throw new Error(`Third-party notices: no source license text for Rust crate ${noticeHeading(crate)} (${crate.where})`);
  }
  const heading = noticeHeading(crate);
  const attributions = names.filter(name => RUST_ATTRIBUTION_FILE.test(name) && !embeddedPaths.has(`${heading}/${name}`));
  return [RULE, `Rust crate ${heading}`, `License: ${crate.license}`, RULE, ...licenses,
    ...attributions.map(name => licenseText(path.join(dir, name))), ''].join('\n');
}

function nshPackageNotices(pkg, embeddedPaths) {
  const dir = pkg.where;
  const names = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const licenses = names.filter(name => RUST_LICENSE_FILE.test(name)).map(name => licenseText(path.join(dir, name)));
  if (licenses.length === 0) {
    throw new Error(`Third-party notices: no source license text for NSH package ${noticeHeading(pkg)} (${dir})`);
  }
  const heading = noticeHeading(pkg);
  const attributions = names.filter(name => RUST_ATTRIBUTION_FILE.test(name) && !embeddedPaths.has(`${heading}/${name}`));
  return [RULE, `NSH package ${heading}`, `License: ${pkg.license}`, RULE, ...licenses,
    ...attributions.map(name => licenseText(path.join(dir, name))), ''].join('\n');
}

/** The section of a package from embedded-packages.mjs. Its folder is that of its embedder, whose own license is not its license. */
function reviewedNotices(entry, dir) {
  const held = entry.texts.map(name => {
    const text = EMBEDDED_LICENSE_TEXTS[name];
    if (!text) throw new Error(`Third-party notices: no held license text ${name} for ${noticeHeading(entry)}`);
    return `--- ${name} ---\n${text}`;
  });
  const shipped = (entry.licenseFiles ?? []).map(file => licenseText(path.join(dir, file)));
  return [RULE, noticeHeading(entry), `License: ${entry.license}`, RULE, ...held, ...shipped, ''].join('\n');
}

function authorOf(pkg) {
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
  return typeof author === 'string' ? author : undefined;
}

/**
 * One section per inventoried package (`licenseInventory(...).packages`, `where` relative to `root`), the Host SEA's
 * Node runtime (`node`: `seaNodeLicense()`), then the first-party files of resources/host/ that need none; throws
 * naming each package that has no license text. The localLicenses map supplies license paths keyed by package `where`.
 */
export function noticesText({ root, packages, node, firstParty, nsh, localLicenses = new Map() }) {
  const missing = [];
  const sections = packages.map(entry => {
    const dir = path.join(root, entry.where);
    if (entry.texts) return reviewedNotices(entry, dir);
    const names = readdirSync(dir).sort();
    const read = name => `--- ${name} ---\n${readFileSync(path.join(dir, name), 'utf8').trimEnd()}`;
    const licenses = names.filter(name => LICENSE_FILE.test(name)).map(read);
    if (licenses.length === 0 && localLicenses.has(entry.where)) {
      licenses.push(licenseText(localLicenses.get(entry.where)));
    }
    const published = licenses.length > 0;
    if (!published) {
      const held = HELD_TEXTS[entry.license];
      if (held === undefined) {
        missing.push(`${noticeHeading(entry)} ${JSON.stringify(entry.license ?? null)}`);
        return '';
      }
      const author = authorOf(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')));
      licenses.push(`--- ${entry.license} (the package publishes no license file; standard text) ---\n${author ? `Author (package.json): ${author}\n\n` : ''}${held}`);
    }
    const origin = entry.embeddedIn ? [`The ${published ? 'license text' : 'declared license'} is that of the installed package; the embedded version can be another one.`] : [];
    return [RULE, noticeHeading(entry), `License: ${entry.license}`, ...origin, RULE, ...licenses, ...names.filter(name => NOTICE_FILE.test(name)).map(read), ''].join('\n');
  });
  if (missing.length > 0) throw new Error(`Third-party notices: no license file and no held text for ${missing.join(', ')}`);
  const runtime = [RULE, nodeHeading(node.version), 'The runtime inside the Host executable (resources/host/). Its LICENSE includes the licenses of the code Node bundles.', RULE,
    `--- LICENSE ---\n${readFileSync(node.licenseFile, 'utf8').trimEnd()}`, ''].join('\n');
  const own = [RULE, 'First-party files in resources/host/ (this repository, no third-party notice):', RULE, ...[...firstParty].sort(), ''].join('\n');
  const npmAndHost = `${sections.join('\n')}\n${runtime}\n${own}`;
  const system = nsh.systemLibraries.length ? [RULE, 'Linux system libraries and runtime dependencies (provided by the OS)', RULE,
    ...nsh.systemLibraries.map(({ name, license }) => `${name}: ${license}`), ''].join('\n') : '';
  const embedded = nsh.embedded.map(({ owner, component, files }) => [RULE, `Embedded ${component} (${owner})`, RULE,
    ...files.map(({ file, text }) => `--- ${file} ---\n${text}`), ''].join('\n')).join('\n');
  const embeddedPaths = new Set(nsh.embedded.flatMap(({ owner, files }) => files.map(({ file }) => `${owner}/${file}`)));
  const nshPackages = (nsh.packages ?? []).map(pkg => nshPackageNotices(pkg, embeddedPaths)).join('\n');
  const cargo = nsh.crates.map(crate => rustNotices(crate, embeddedPaths)).join('\n');
  return `Third-party notices for the NSH Mixed desktop app and its Host.\n\n${npmAndHost}\n${nshPackages ? `${nshPackages}\n` : ''}${cargo}\n${embedded}\n${system}`;
}
