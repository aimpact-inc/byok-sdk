import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appImageRuntimeLayout, verifyAppImagePrefix } from './appimage-runtime.mjs';
import { checkAppImageRuntimeNotice } from './license-gate.mjs';

const GTK = 'libgtk-4-1 (>= 4.14)';
const GLIBC = 'libc6 (>= 2.39)';
const SECRET_SERVICE = 'libsecret-tools';
const GNOME_TRAY = 'gnome-shell-extension-appindicator';

// Only the OS may supply these libraries. Do not copy them into the bundle or AppDir.
const SYSTEM = [
  [GTK, 'LGPL-2.1-or-later', ['libgtk-4.so.1']],
  [GLIBC, 'LGPL-2.1-or-later', ['ld-linux-x86-64.so.2', 'libc.so.6', 'libdl.so.2', 'libm.so.6', 'libpthread.so.0', 'librt.so.1', 'libutil.so.1', 'libresolv.so.2']],
  ['libglib2.0-0t64', 'LGPL-2.1-or-later', ['libglib-2.0.so.0', 'libgio-2.0.so.0', 'libgmodule-2.0.so.0', 'libgobject-2.0.so.0']],
  ['libpango-1.0-0', 'LGPL-2.1-or-later', ['libpango-1.0.so.0']],
  ['libpangocairo-1.0-0', 'LGPL-2.1-or-later', ['libpangocairo-1.0.so.0']],
  ['libpangoft2-1.0-0', 'LGPL-2.1-or-later', ['libpangoft2-1.0.so.0']],
  ['libcairo2', 'LGPL-2.1-only OR MPL-1.1', ['libcairo.so.2']],
  ['libcairo-gobject2', 'LGPL-2.1-only OR MPL-1.1', ['libcairo-gobject.so.2']],
  ['libgdk-pixbuf-2.0-0', 'LGPL-2.1-or-later', ['libgdk_pixbuf-2.0.so.0']],
  ['libgraphene-1.0-0', 'MIT', ['libgraphene-1.0.so.0']],
  ['libharfbuzz0b', 'MIT', ['libharfbuzz.so.0']],
  ['libfontconfig1', 'MIT', ['libfontconfig.so.1']],
  // The pinned NSH Linux runner keeps its GStreamer sound feature in release packages.
  // ADR-0073 D2: the WebView that shows the Host's loopback viewer page (`webview` capability) links WebKitGTK 6.
  ['libwebkitgtk-6.0-4', 'LGPL-2.1-or-later AND BSD-2-Clause', ['libwebkitgtk-6.0.so.4']],
  ['libjavascriptcoregtk-6.0-1', 'LGPL-2.1-or-later AND BSD-2-Clause', ['libjavascriptcoregtk-6.0.so.1']],
  ['libsoup-3.0-0', 'LGPL-2.0-or-later', ['libsoup-3.0.so.0']],
  ['libgstreamer1.0-0', 'LGPL-2.0-or-later', ['libgstreamer-1.0.so.0', 'libgstbase-1.0.so.0']],
  ['libgstreamer-plugins-base1.0-0', 'LGPL-2.0-or-later', ['libgstapp-1.0.so.0', 'libgstaudio-1.0.so.0']],
  ['libgcc-s1', 'GPL-3.0-or-later WITH GCC-exception-3.1', ['libgcc_s.so.1']],
  ['libstdc++6', 'GPL-3.0-or-later WITH GCC-exception-3.1', ['libstdc++.so.6']],
  // The Node 26 binary that --build-sea writes the Host into links libatomic.
  ['libatomic1', 'GPL-3.0-or-later WITH GCC-exception-3.1', ['libatomic.so.1']],
];

function systemSonames(file, dynamic) {
  const names = [...dynamic.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map(match => match[1]);
  if (!names.length) throw new Error(`Linux license gate: expected a dynamically linked ELF at ${file}`);
  assert.doesNotMatch(dynamic, /\((?:RPATH|RUNPATH)\)/, `Linux license gate: ${file} redirects system library lookups`);
  return names;
}

/** Audit each ELF's direct DT_NEEDED entries and derive its .deb dependencies from the same review. */
export function auditLinuxLinks(binaries, run) {
  const needed = new Set(binaries.flatMap(file => systemSonames(file, run('readelf', ['--wide', '--dynamic', file], { capture: true }))));
  assert.ok(needed.has('libgtk-4.so.1') && needed.has('libc.so.6'), 'NSH Mixed Linux package must link system GTK 4 and glibc');
  const unknown = [...needed].filter(name => !SYSTEM.some(([, , sonames]) => sonames.includes(name)));
  if (unknown.length) throw new Error(`Linux license gate: unreviewed ELF dependencies: ${unknown.join(', ')}`);
  const libraries = SYSTEM.filter(([, , sonames]) => sonames.some(name => needed.has(name)))
    .map(([name, license]) => ({ name, license }));
  return [...libraries, { name: SECRET_SERVICE, license: 'LGPL-2.1-or-later' },
    { name: GNOME_TRAY, license: 'GPL-2.0-or-later (optional StatusNotifierItem host for GNOME)' }];
}

export function verifyLinuxMetadata({ desktop, icon, id, executable }) {
  const entry = readFileSync(desktop, 'utf8');
  for (const value of ['[Desktop Entry]', 'Type=Application', `Icon=${id}`]) {
    assert.ok(entry.split(/\r?\n/).includes(value), `${desktop}: missing ${value}`);
  }
  const commands = [...entry.matchAll(/^Exec=(.+)$/gm)].map(([, value]) => value.trim());
  assert.ok(commands.length === 1 && [executable, `${executable} %u`, `${executable} %U`].includes(commands[0]),
    `${desktop}: Exec must launch ${executable}`);
  const png = readFileSync(icon);
  assert.ok(png.length >= 33 && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && png.readUInt32BE(8) === 13 && png.toString('ascii', 12, 16) === 'IHDR'
    && png.readUInt32BE(16) === 256 && png.readUInt32BE(20) === 256, `${icon}: expected NSH's 256 x 256 PNG icon`);
}

/** Project the package to a Linux installation tree. current_exe resolves the launcher symlink to the Host's sibling. */
export function stageLinuxInstall({ app, stage, id, executable, run }) {
  const prefix = path.join(stage, 'usr');
  const install = path.join(prefix, 'lib', id);
  const desktop = path.join(app, `${id}.desktop`);
  const icon = path.join(app, `${id}.png`);
  verifyLinuxMetadata({ desktop, icon, id, executable });
  run('desktop-file-validate', [desktop]);

  const relaunch = `${id}/${executable}`;
  const bundledLibraries = readdirSync(app, { recursive: true }).filter(file => /\.so(?:\.|$)/.test(file));
  assert.deepEqual(bundledLibraries, [], 'Linux license gate: package includes shared libraries');
  mkdirSync(path.dirname(install), { recursive: true });
  cpSync(app, install, { recursive: true, verbatimSymlinks: true });
  const bin = path.join(prefix, 'bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(`../lib/${relaunch}`, path.join(bin, executable));
  const projections = [
    [desktop, path.join(prefix, 'share', 'applications', `${id}.desktop`)],
    [icon, path.join(prefix, 'share', 'icons', 'hicolor', '256x256', 'apps', `${id}.png`)],
    [path.join(app, `${id}.metainfo.xml`), path.join(prefix, 'share', 'metainfo', `${id}.metainfo.xml`)],
  ];
  for (const [from, to] of projections) {
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to);
  }
}

export function auditAppImageRuntime(runtime, run) {
  const bytes = readFileSync(runtime);
  const { pie, digestRange } = appImageRuntimeLayout(bytes);
  const dynamic = run('readelf', ['--wide', '--dynamic', runtime], { capture: true, env: { LC_ALL: 'C' } });
  assert.doesNotMatch(dynamic, /\(NEEDED\)/, 'Static AppImage runtime must have no DT_NEEDED entries');
  assert.doesNotMatch(dynamic, /\((?:RPATH|RUNPATH)\)/, 'AppImage runtime must not redirect system library lookups');
  if (pie) assert.match(dynamic, /\(FLAGS_1\)\s+Flags:[^\n]*\bPIE\b/, 'AppImage runtime must be an ELF executable, not a shared object');
  return { bytes, digestRange };
}

const RUNTIME_NOTICE = 'APPIMAGE_RUNTIME_NOTICE.txt';

export function buildAppImage({ stage, appDir, output, runtime, runtimeNotice, app, executable, systemLibraries, run }) {
  assert.ok(runtime?.trim(), 'AppImage packaging requires an explicit --runtime-file with a static Type 2 runtime');
  assert.ok(runtimeNotice?.trim(), 'AppImage packaging requires --runtime-notice with the runtime license and bundled notices');
  const notice = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(runtimeNotice)).trim();
  assert.ok(notice, `AppImage runtime notice is empty: ${runtimeNotice}`);
  checkAppImageRuntimeNotice(notice);
  const privateDir = path.join(path.dirname(appDir), 'appimage-runtime');
  mkdirSync(privateDir, { mode: 0o700 });
  const stagedRuntime = path.join(privateDir, 'runtime-x86_64');
  copyFileSync(runtime, stagedRuntime, constants.COPYFILE_EXCL);
  const { bytes, digestRange } = auditAppImageRuntime(stagedRuntime, run);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  cpSync(stage, appDir, { recursive: true, verbatimSymlinks: true });
  const icon = `${app.id}.png`;
  const desktop = `${app.id}.desktop`;
  cpSync(path.join(appDir, 'usr', 'share', 'applications', desktop), path.join(appDir, desktop));
  cpSync(path.join(appDir, 'usr', 'share', 'icons', 'hicolor', '256x256', 'apps', icon), path.join(appDir, icon));
  symlinkSync(icon, path.join(appDir, '.DirIcon'));
  writeFileSync(path.join(appDir, 'AppRun'), `#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexec "$HERE/usr/lib/${app.id}/${executable}" "$@"\n`, { flag: 'wx', mode: 0o755 });
  writeFileSync(path.join(appDir, 'SYSTEM-REQUIREMENTS.txt'), [
    'Required host packages (Ubuntu):',
    ...systemLibraries.map(entry => entry.name).filter(name => name !== GNOME_TRAY),
    '',
    `Optional GNOME tray integration: ${GNOME_TRAY}.`,
    'Mounted launch requires kernel FUSE (/dev/fuse) and fusermount3 (Ubuntu package: fuse3).',
    'Extract-and-run mode works without FUSE.',
    `The static Type 2 runtime bundles libfuse3, Squashfuse, zstd and zlib. See ${RUNTIME_NOTICE} for sources and licenses.`,
    '',
  ].join('\n'), { flag: 'wx' });
  writeFileSync(path.join(appDir, RUNTIME_NOTICE), `AppImage runtime SHA-256: ${sha256}\n\n${notice}\n`, { flag: 'wx' });
  run('appimagetool', ['--no-appstream', '--runtime-file', stagedRuntime, appDir, output], { env: { ARCH: 'x86_64', APPIMAGE_EXTRACT_AND_RUN: '1' } });
  verifyAppImagePrefix(output, bytes, digestRange);
  return { sha256, libraries: [], notice: RUNTIME_NOTICE };
}

export function buildDeb({ stage, output, app, packageName, systemLibraries, run }) {
  const depends = systemLibraries.map(({ name }) => name).filter(name => name !== GNOME_TRAY).join(', ');
  const control = [
    `Package: ${packageName}`,
    `Version: ${app.version}`,
    'Architecture: amd64',
    'Maintainer: BYOK SDK',
    'Section: utils',
    'Priority: optional',
    `Depends: ${depends}`,
    `Suggests: ${GNOME_TRAY}`,
    `Description: ${app.name} desktop app`,
    '',
  ].join('\n');
  const controlDir = path.join(stage, 'DEBIAN');
  mkdirSync(controlDir);
  writeFileSync(path.join(controlDir, 'control'), control, { flag: 'wx' });
  run('dpkg-deb', ['--build', '--root-owner-group', stage, output]);
  const actual = run('dpkg-deb', ['--field', output, 'Depends'], { capture: true }).trim();
  assert.equal(actual, depends, 'Built .deb dependency metadata drift');
  const suggests = run('dpkg-deb', ['--field', output, 'Suggests'], { capture: true }).trim();
  assert.equal(suggests, GNOME_TRAY, 'Built .deb tray metadata drift');
}
